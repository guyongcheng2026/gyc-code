// TUI 诊断日志：仅在 GYCCODE_TUI_DEBUG=1 时启用，写入临时目录文件。
// 目的：斜杠命令等交互链路出现「静默失效」时，能一次拿到确凿证据而不是靠猜。
// 安全约束：默认完全关闭（零开销）；写日志失败一律吞掉，绝不影响 TUI 主流程。
import { appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

export function diagEnabled(): boolean {
  return process.env.GYCCODE_TUI_DEBUG === "1"
}

export function diagPath(): string {
  return path.join(tmpdir(), "gyc-tui-diag.log")
}

export function diag(event: string, data?: Record<string, unknown>): void {
  if (!diagEnabled()) return
  try {
    appendFileSync(diagPath(), `${new Date().toISOString()} ${event} ${JSON.stringify(data ?? {})}\n`)
  } catch {
    // 诊断绝不能影响主流程
  }
}
