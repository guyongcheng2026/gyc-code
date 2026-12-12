// P2-4 MCP 技能命名：生成 / 判定 / 拆解 / 清单转换
import { describe, expect, it } from "bun:test"
import { isMcpSkillName, mcpSkillName, mcpToolsToSkills, splitMcpSkillName } from "./mcp-skills"

describe("mcpSkillName", () => {
  it("生成 server:tool", () => {
    expect(mcpSkillName("security", "check")).toBe("security:check")
  })
  it("空名或含冒号抛错", () => {
    expect(() => mcpSkillName("", "t")).toThrow()
    expect(() => mcpSkillName("a:b", "t")).toThrow()
    expect(() => mcpSkillName("s", "a:b")).toThrow()
  })
})

describe("splitMcpSkillName / isMcpSkillName", () => {
  it("拆解合法名", () => {
    expect(splitMcpSkillName("security:check")).toEqual({ server: "security", tool: "check" })
    expect(splitMcpSkillName("a:b:c")).toEqual({ server: "a", tool: "b:c" })
  })
  it("普通技能名不算 MCP", () => {
    expect(isMcpSkillName("review")).toBe(false)
    expect(splitMcpSkillName(":x")).toBeUndefined()
    expect(splitMcpSkillName("x:")).toBeUndefined()
  })
})

describe("mcpToolsToSkills", () => {
  it("批量转换并带描述", () => {
    const skills = mcpToolsToSkills("security", [
      { name: "check", description: "扫描注入" },
      { name: "audit" },
    ])
    expect(skills).toHaveLength(2)
    expect(skills[0]).toEqual({ name: "security:check", description: "扫描注入", source: "mcp", server: "security" })
    expect(skills[1]?.description).toContain("security:audit")
  })
})
