import { Effect, Stream } from "effect"
import iconv from "iconv-lite"

// 文本文件编码探测与解码（Windows 中文环境 GBK 兼容）
//
// 背景：Windows 中文系统存在大量 GBK/GB18030 存量文件（.bat、旧配置、csv/txt）。
// 若固定按 UTF-8 解码，GBK 字节会被解成 U+FFFD 替换符，模型读到乱码、写回时
// 原始内容永久损坏。本工具先探测编码，再按实际编码解码：
//   - UTF-8 BOM（EF BB BF）→ utf-8（TextDecoder 自动剥离 BOM）
//   - 无 BOM → 尝试 utf-8 严格解码；失败 → gb18030（GBK 超集，运行时原生支持）
// 探测基于文件头采样；流式解码全程使用同一编码，保证跨 chunk 边界一致。

export type TextFileEncoding = "utf-8" | "gb18030"

const UTF8_BOM: readonly number[] = [0xef, 0xbb, 0xbf]

/** 按文件头采样探测编码：UTF-8 BOM 优先；无 BOM 时 utf-8 严格解码失败则回退 gb18030。 */
export function detectTextEncoding(sample: Uint8Array): TextFileEncoding {
  if (
    sample.length >= 3 &&
    sample[0] === UTF8_BOM[0] &&
    sample[1] === UTF8_BOM[1] &&
    sample[2] === UTF8_BOM[2]
  ) {
    return "utf-8"
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample)
    return "utf-8"
  } catch {
    return "gb18030"
  }
}

/** 剥离字符串开头的 UTF-8 BOM（\uFEFF）：Node/effect 的 readFileString 保留 BOM，
 * JSON/JSONC 解析前应统一剥离（jsonc-parser 遇 BOM 报 InvalidSymbol）。 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** 按探测编码创建解码器（utf-8 自动剥离 BOM；gb18030 覆盖 GBK 全量字节，无非法序列）。 */
export function createFileDecoder(encoding: TextFileEncoding): TextDecoder {
  return new TextDecoder(encoding)
}

/** 完整 buffer 自适应解码：UTF-8 严格解码失败则按 GB18030 解码（Windows 子进程/ripgrep 输出）。 */
export function decodeBufferText(bytes: Uint8Array): string {
  return createFileDecoder(detectTextEncoding(bytes)).decode(bytes)
}

function hasNonAscii(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i]! >= 0x80) return true
  }
  return false
}

type Utf8Scan = "valid" | "incomplete" | "invalid"

/**
 * 校验 UTF-8 字节序列。区分「尾部是多字节字符被 chunk 截断」与「确实不是 UTF-8」：
 * 前者需要继续缓冲等待后续 chunk，后者才应判定为 GB18030。
 */
function scanUtf8(bytes: Uint8Array): Utf8Scan {
  let i = 0
  while (i < bytes.length) {
    const b = bytes[i]!
    if (b < 0x80) {
      i++
      continue
    }
    let need: number
    if (b >= 0xc2 && b <= 0xdf) need = 1
    else if (b >= 0xe0 && b <= 0xef) need = 2
    else if (b >= 0xf0 && b <= 0xf4) need = 3
    else return "invalid"
    if (i + need >= bytes.length) {
      // 尾字节不足：已到达的续字节仍必须合法，否则立即判非法
      for (let j = i + 1; j < bytes.length; j++) {
        if ((bytes[j]! & 0xc0) !== 0x80) return "invalid"
      }
      return "incomplete"
    }
    for (let j = 1; j <= need; j++) {
      if ((bytes[i + j]! & 0xc0) !== 0x80) return "invalid"
    }
    const b1 = bytes[i + 1]!
    // 过短编码 / 代理区 / 超出 Unicode 范围
    if (b === 0xe0 && b1 < 0xa0) return "invalid"
    if (b === 0xed && b1 >= 0xa0) return "invalid"
    if (b === 0xf0 && b1 < 0x90) return "invalid"
    if (b === 0xf4 && b1 >= 0x90) return "invalid"
    i += need + 1
  }
  return "valid"
}

/**
 * 子进程输出的流式自适应解码（Windows 中文环境兼容）。
 *
 * 不能只看首个 chunk 就锁定编码：Windows 上 PowerShell/cmd 的报错或原生工具输出
 * 常以 ASCII 开头（如 `git : `），随后才是 GBK 字节；首 chunk 纯 ASCII 会被误判为
 * UTF-8，后续 GBK 中文全部变成 U+FFFD 乱码（实测 2026-12-28 会话中出现）。
 * 因此：
 *   - 编码未定且累计缓冲仍为纯 ASCII：ASCII 在 UTF-8/GB18030 中字节一致，直接流式输出；
 *   - 首次出现非 ASCII：缓冲并校验 UTF-8（允许尾部被 chunk 截断的 incomplete），
 *     合法则切 UTF-8 流式解码，非法则切 GB18030 并累积到流结束一次性解码；
 *   - 流结束时仍未定：按完整缓冲探测一次。
 */
export function decodeSubprocessStream<R, E>(stream: Stream.Stream<Uint8Array, E, R>): Stream.Stream<string, E, R> {
  return Stream.unwrap(
    Effect.sync(() => {
      const state: { encoding?: TextFileEncoding; utf8?: TextDecoder; pending: Uint8Array[]; total: number } = {
        pending: [],
        total: 0,
      }
      const push = (bytes: Uint8Array) => {
        state.pending.push(bytes)
        state.total += bytes.length
      }
      const mergePending = (): Uint8Array => {
        const merged = new Uint8Array(state.total)
        let offset = 0
        for (const bytes of state.pending) {
          merged.set(bytes, offset)
          offset += bytes.length
        }
        state.pending = []
        state.total = 0
        return merged
      }
      const decode = (bytes: Uint8Array): string => {
        if (state.encoding === "utf-8") return state.utf8!.decode(bytes, { stream: true })
        if (state.encoding === "gb18030") {
          push(bytes)
          return ""
        }
        if (state.pending.length === 0 && !hasNonAscii(bytes)) {
          return new TextDecoder("utf-8").decode(bytes)
        }
        push(bytes)
        const merged = mergePending()
        const scan = scanUtf8(merged)
        if (scan === "incomplete") {
          push(merged)
          return ""
        }
        if (scan === "valid") {
          state.encoding = "utf-8"
          state.utf8 = new TextDecoder("utf-8")
          return state.utf8.decode(merged, { stream: true })
        }
        state.encoding = "gb18030"
        push(merged)
        return ""
      }
      const flush = (): string => {
        if (state.encoding === "gb18030") {
          return new TextDecoder("gb18030").decode(mergePending())
        }
        if (state.encoding === "utf-8") return state.utf8?.decode() ?? ""
        if (state.pending.length === 0) return ""
        return decodeBufferText(mergePending())
      }
      return stream.pipe(
        Stream.map((bytes) => decode(bytes)),
        Stream.concat(
          Stream.suspend(() => {
            const tail = flush()
            return tail === "" ? Stream.empty : Stream.make(tail)
          }),
        ),
      )
    }),
  )
}

/** 写回前的统一编码入口：剥离内容自带 BOM，按目标编码与 BOM 状态返回字符串（utf-8）或字节（gb18030）。
 * writeWithDirs / writeIfUnchanged 均接受 string | Uint8Array，各写链路可直接使用。 */
export function encodeForWrite(text: string, encoding: TextFileEncoding, bom: boolean): string | Uint8Array {
  const stripped = text.replace(/^\uFEFF+/, "")
  if (encoding === "utf-8") return bom ? `\uFEFF${stripped}` : stripped
  return iconv.encode(stripped, "gb18030")
}
