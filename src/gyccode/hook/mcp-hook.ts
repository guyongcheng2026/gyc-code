// P1-3 hook 直接调用 MCP 工具（对标 Claude Code `type: "mcp_tool"`）：
// 无需为一次校验 spawn 子进程——把 hook 事件输入序列化后交给已连接的 MCP 工具，
// 工具返回值按与 command hook 相同的 JSON 约定解析（decision/message/...）。
import { parseHookOutput } from "./executor"
import type { HookConfig, HookInput, HookOutcome } from "./types"

/** MCP 工具调用器：由调用方注入（连接/会话细节不泄漏到 hook 层）。 */
export type McpToolCaller = (tool: string, args: Record<string, unknown>) => Promise<string>

/** hook.command 的 mcp_tool 约定：`server:tool` 或 `server/tool`。 */
export function parseMcpHookTarget(command: string): { server: string; tool: string } | undefined {
  const match = /^([^:/]+)[:/](.+)$/.exec(command.trim())
  if (!match) return undefined
  const server = match[1]?.trim() ?? ""
  const tool = match[2]?.trim() ?? ""
  if (!server || !tool) return undefined
  return { server, tool }
}

/**
 * 执行一个 mcp_tool hook：把事件输入作为参数传给 MCP 工具，解析其返回文本。
 * 任何失败（未配置/目标非法/工具报错）都不向上抛，仅记录在 outcome.error。
 */
export async function runMcpHook(
  callTool: McpToolCaller,
  hook: HookConfig,
  input: HookInput,
): Promise<HookOutcome> {
  const started = Date.now()
  const target = parseMcpHookTarget(hook.command)
  if (!target) {
    return {
      hook,
      exitCode: null,
      stdout: "",
      stderr: "",
      duration: 0,
      output: undefined,
      error: `mcp_tool hook 的 command 需为 "server:tool" 形式，实际为 "${hook.command}"`,
    }
  }
  try {
    const stdout = await callTool(hook.command.trim(), {
      event: hook.event,
      ...input,
    })
    return {
      hook,
      exitCode: 0,
      stdout,
      stderr: "",
      duration: Date.now() - started,
      output: parseHookOutput(stdout),
      error: undefined,
    }
  } catch (error) {
    return {
      hook,
      exitCode: null,
      stdout: "",
      stderr: "",
      duration: Date.now() - started,
      output: undefined,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
