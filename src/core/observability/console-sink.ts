/**
 * 把 console.warn / console.error（以及可选的 stdout/stderr 直写）改写到日志文件。
 *
 * 背景（2026-12-14 实测）：`log-error.ts` 的 logWarn/logError 直接调
 * `console.warn` / `console.error`，而 TUI 的 worker 与 OpenTUI 共用同一个终端——
 * 任何一次 console 输出都会把裸文本糊在渲染层上。现场两次：
 *   1. `[prompt-injection.model-input] 模型输入检测到提示注入模式…` 整行覆盖输入框；
 *   2. `[core.models-dev] Error: Failed to fetch models.dev` 连同 Effect Cause 的
 *      十几行 `at Object.~effect/Effect/args (dist/worker.js:…)` 铺满屏幕。
 * worker 的设计约定本来就是「绝不写 stdout/stderr，避免污染 TUI 渲染」
 * （cli/tui/worker.ts:21），这里把它落实成硬约束。
 *
 * 两条拦截线：
 *   - console.warn / console.error：所有 logWarn/logError 都走这条；
 *   - process.stdout.write / process.stderr.write：库代码绕过 console 直写时兜底。
 *     只有 worker 需要（主进程的渲染器就写在 stdout 上），故由调用方显式开启。
 *
 * 审计落库（error_audit 表 / gyccode.log 的 scope 行）由 dispatchErrorAudit
 * 独立完成，不受本函数影响。返回值是卸载函数，非 TUI 场景与测试可以还原。
 */

import { appendFile, mkdir } from "node:fs/promises"
import path from "node:path"

const THROTTLE_MS = 1000
/** 单行上限：Effect Cause 之类的巨型对象不能把日志刷成几 MB 一行。 */
const MAX_LINE_CHARS = 4000

const format = (value: unknown): string => {
  if (typeof value === "string") return value
  if (value instanceof Error) return value.stack ?? value.message
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

export interface ConsoleSinkOptions {
  /** 日志里的 run 标记，便于区分主进程与 worker。 */
  readonly run?: string
  /** 同时拦截 process.stdout/stderr 直写。仅 worker 使用：主进程的渲染器写 stdout。 */
  readonly redirectStreams?: boolean
}

export function installConsoleLogSink(file: string, options: ConsoleSinkOptions = {}): () => void {
  const run = options.run ?? "worker"
  const original = { warn: console.warn, error: console.error, out: process.stdout.write, err: process.stderr.write }
  let queue: Promise<void> = Promise.resolve()
  let lastKey = ""
  let lastAt = 0

  const write = (level: "Warn" | "Error" | "Info", args: readonly unknown[]) => {
    const raw = args.map(format).join(" ")
    const message = raw.length > MAX_LINE_CHARS ? `${raw.slice(0, MAX_LINE_CHARS)}…[截断]` : raw
    // 同一条消息 1 秒内只落一次：console 常被放在流式/循环路径上，
    // 不节流会瞬间把日志刷成噪音（与 logging.ts 的 WARN 节流同口径）。
    const now = Date.now()
    const key = `${level}:${message}`
    if (key === lastKey && now - lastAt < THROTTLE_MS) return
    lastKey = key
    lastAt = now
    const line = JSON.stringify({ timestamp: new Date().toISOString(), level, run, message }) + "\n"
    // 串行追加保证顺序；写盘失败一律吞掉——记日志绝不能成为新的故障源。
    queue = queue
      .then(() => mkdir(path.dirname(file), { recursive: true }))
      .then(() => appendFile(file, line))
      .catch(() => undefined)
  }

  const streamWrite = (level: "Info" | "Warn") => {
    return ((chunk: string | Uint8Array) => {
      // 空写常见于「等 stdout 刷干净」的握手（cli/cmd/run.ts:616），不必落日志。
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
      if (text.length > 0) write(level, [text.replace(/\r?\n$/, "")])
      return true
    }) as typeof process.stdout.write
  }

  console.warn = (...args: unknown[]) => write("Warn", args)
  console.error = (...args: unknown[]) => write("Error", args)
  const redirected = options.redirectStreams === true
  if (redirected) {
    process.stdout.write = streamWrite("Info")
    process.stderr.write = streamWrite("Warn")
  }

  return () => {
    console.warn = original.warn
    console.error = original.error
    // 未接管流时不得覆盖他人对 stdout/stderr 的改动（主进程渲染器就写在那里）
    if (redirected) {
      process.stdout.write = original.out
      process.stderr.write = original.err
    }
  }
}

export * as ConsoleSink from "./console-sink"
