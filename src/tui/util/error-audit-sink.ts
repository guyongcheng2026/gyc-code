/**
 * TUI 进程的错误审计落盘通道。
 *
 * 背景（2026-10-11 稳定性排查）：`setErrorAuditSink` 此前只在
 * `src/gyccode/effect/app-runtime.ts:188` 注入，而 TUI 进程（bin/gyc →
 * src/cli/cmd/tui.ts）走的是另一条链、根本没有 Database.Service，于是 sink
 * 恒为 undefined：`dispatchErrorAudit` 直接 return，`logError` 的内容只进
 * console —— 全屏 TUI 下被画面淹没、也不落盘。观察到的后果：error_audit 表
 * 0 条、gyccode.log 里搜不到任何 `[scope]` 错误行，**渲染异常长期无痕**
 * （本次侧栏/内联元素两处缺陷全靠 headless 复现才定位，就是栽在这个盲区）。
 *
 * TUI 侧落库不可行（无 DB），故退一步：把审计记录追加进 gyccode.log ——
 * 与 `core/observability/logging.ts` 的 fileLogger 同一文件、同一条 rotation
 * 链，保证错误事后可检索。写入失败一律吞掉：记错误绝不能成为新的故障源。
 */
import { appendFile, stat, rename } from "node:fs/promises"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { Global } from "@core/global"
import { setErrorAuditSink } from "@core/observability/error-audit"

export function installTuiErrorAuditSink(file = path.join(Global.Path.log, "gyccode.log")): () => void {
  // Global 改为惰性建目录后，此处不能假设日志目录已存在；否则首次安装/清空缓存后
  // appendFileSync 会静默失败，审计记录全部丢失。
  try {
    mkdirSync(path.dirname(file), { recursive: true })
  } catch {
    // 目录创建失败不阻断安装：写入本身失败也会被 sink 内的 try/catch 吞掉
  }
  // 异步有界队列：logError 挂在流式/渲染高频路径上，同步 appendFileSync 会直接卡帧
  // （2026-12-13 排查：流式期每次错误都同步写盘）。改为攒批 + setImmediate 异步写；
  // 队列超上限丢弃最旧——审计宁可少记，也不能拖慢 UI。
  const queue: string[] = []
  let scheduled = false
  const MAX_QUEUE = 500
  const ROTATE_MAX_BYTES = 10 * 1024 * 1024 // 10MB，超过则轮转，防止 gyccode.log 无界增长
  const rotateIfNeeded = async (): Promise<void> => {
    try {
      const { size } = await stat(file)
      if (size < ROTATE_MAX_BYTES) return
      const rotated = `${file}.1`
      await rename(file, rotated)
    } catch {
      // 文件不存在或重命名失败：跳过轮转，写入失败本身会被 appendFile 的 catch 吞掉
    }
  }
  const flush = async () => {
    scheduled = false
    if (queue.length === 0) return
    await rotateIfNeeded()
    const batch = queue.splice(0, queue.length).join("")
    void appendFile(file, batch).catch(() => {
      // 审计写入失败不改变主流程
    })
  }
  const enqueue = (line: string) => {
    queue.push(line)
    if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE)
    if (scheduled) return
    scheduled = true
    setImmediate(flush)
  }
  setErrorAuditSink((record) => {
    const session = record.sessionID ? ` session.id=${record.sessionID}` : ""
    const fields = record.fields ? ` fields=${JSON.stringify(record.fields)}` : ""
    enqueue(
      `timestamp=${new Date().toISOString()} level=Error run=tui scope=${record.scope}${session} message=${JSON.stringify(record.message)}${fields}\n`,
    )
  })
  return () => {
    setErrorAuditSink(undefined)
    // 卸载时尽力冲刷剩余队列（不等待，避免阻塞退出）
    if (queue.length > 0) flush()
  }
}
