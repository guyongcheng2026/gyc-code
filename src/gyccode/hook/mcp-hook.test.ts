// P1-3 mcp_tool hook：目标解析 + 注入调用器执行 + 输出解析 + 失败降级
import { describe, expect, it } from "bun:test"
import { parseMcpHookTarget, runMcpHook } from "./mcp-hook"

const hook = { event: "PreToolUse", command: "security:check", type: "mcp_tool" as const }
const input = {
  hook_event_name: "PreToolUse",
  session_id: "s1",
  cwd: "/work",
  tool_name: "bash",
  tool_input: { command: "ls" },
}

describe("parseMcpHookTarget", () => {
  it("支持 server:tool 与 server/tool", () => {
    expect(parseMcpHookTarget("security:check")).toEqual({ server: "security", tool: "check" })
    expect(parseMcpHookTarget("security/check")).toEqual({ server: "security", tool: "check" })
  })

  it("非法格式返回 undefined", () => {
    expect(parseMcpHookTarget("plain-command")).toBeUndefined()
    expect(parseMcpHookTarget(":tool")).toBeUndefined()
    expect(parseMcpHookTarget("server:")).toBeUndefined()
  })
})

describe("runMcpHook", () => {
  it("把事件输入传给工具并解析 JSON 决策", async () => {
    let received: { tool: string; args: Record<string, unknown> } | undefined
    const outcome = await runMcpHook(
      async (tool, args) => {
        received = { tool, args }
        return JSON.stringify({ decision: "deny", message: "被安全策略拒绝" })
      },
      hook,
      input,
    )
    expect(received?.tool).toBe("security:check")
    expect(received?.args.event).toBe("PreToolUse")
    expect(received?.args.tool_name).toBe("bash")
    expect(outcome.output?.decision).toBe("deny")
    expect(outcome.output?.message).toBe("被安全策略拒绝")
    expect(outcome.exitCode).toBe(0)
  })

  it("非 JSON 返回视为无结构化决策", async () => {
    const outcome = await runMcpHook(async () => "all good", hook, input)
    expect(outcome.output).toBeUndefined()
    expect(outcome.exitCode).toBe(0)
  })

  it("工具抛错折叠为 error 而不向上抛", async () => {
    const outcome = await runMcpHook(async () => {
      throw new Error("mcp down")
    }, hook, input)
    expect(outcome.error).toContain("mcp down")
    expect(outcome.output).toBeUndefined()
  })

  it("非法 command 直接返回 error", async () => {
    const outcome = await runMcpHook(async () => "{}", { ...hook, command: "plain" }, input)
    expect(outcome.error).toContain("server:tool")
  })
})
