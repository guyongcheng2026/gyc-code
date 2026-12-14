/**
 * 把 console.warn / console.error 改写到日志文件。
 *
 * 背景（2026-12-14 实测）：`log-error.ts` 的 logWarn/logError 直接调
 * `console.warn` / `console.error`，而 TUI 的 worker 与 OpenTUI 共用同一个终端——
 * 任何一次 console 输出都会把裸文本糊在渲染层上（现场：`[prompt-injection.model-input]
 * 模型输入检测到提示注入模式…` 整行覆盖在输入框上）。worker 的设计约定本来就是
 * 「绝不写 stdout/stderr，避免污染 TUI 渲染」（cli/tui/worker.ts:21），这里把它
 * 落实成硬约束。
 *
 * 只接管 warn / error：worker 内 log/info/debug 没有调用点，接管反而会吞掉临时
 * 排障输出。返回值是卸载函数，非 TUI 场景与测试可以还原。
 *
 * 审计落库（error_audit 表 / gyccode.log 的 scope 行）由 dispatchErrorAudit
 * 独立完成，不受本函数影响。
 */

import { appendFile, mkdir } from "node:fs/promises"
import path from "node:path"

const THROTTLE_MS = 1000

const format = (value: unknown): string => {
  if (typeof value === "string") return value
  if (value instanceof Error) return value.stack ?? value.message
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

export function installConsoleLogSink(file: string, run = "worker"): () => void {
  const original = { warn: console.warn, error: console.error }
  let queue: Promise<void> = Promise.resolve()
  let lastKey = ""
  let lastAt = 0

  const write = (level: "Warn" | "Error", args: readonly unknown[]) => {
    const message = args.map(format).join(" ")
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

  console.warn = (...args: unknown[]) => write("Warn", args)
  console.error = (...args: unknown[]) => write("Error", args)

  return () => {
    console.warn = original.warn
    console.error = original.error
  }
}

export * as ConsoleSink from "./console-sink"
