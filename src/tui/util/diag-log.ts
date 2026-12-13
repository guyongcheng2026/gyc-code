// TUI 诊断日志（临时诊断版）。
//
// 注意：build 时 bun 会把 `process.env.GYCCODE_TUI_DEBUG` 这类「字面量属性访问」
// 常量折叠为 undefined，导致 diagEnabled() 恒 false、整个 diag() 被 DCE 移除，
// 于是 dist 里根本没有诊断代码（已实测确认）。
// 因此这里用「变量索引」读取环境变量，绕过静态折叠；并保留 ALWAYS 开关用于
// 一次性取证（定位完成后请把 ALWAYS 改回 false）。
import { appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

/** 取证已完成，恢复为「仅显式开启」——避免无条件同步写盘影响运行时性能。 */
const ALWAYS = false

function readEnv(name: string): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
  return env?.[name]
}

export function diagEnabled(): boolean {
  if (ALWAYS) return true
  return readEnv("GYCCODE_TUI_DEBUG") === "1"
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
