// P2-4 MCP 服务器自带 skills（对标 Claude Code `server:skill`）：
// 把 MCP 工具以 `<server>:<tool>` 形式暴露为技能名，出现在 `/` 菜单，
// 与本地 SKILL.md 技能共存；本模块只做命名与解析（纯逻辑），连接由 MCP 层负责。

export const MCP_SKILL_SEPARATOR = ":"

/** 生成 MCP 技能名：`server:tool`。 */
export function mcpSkillName(server: string, tool: string): string {
  const s = server.trim()
  const t = tool.trim()
  if (!s || !t) throw new Error("MCP 技能名需要非空的 server 与 tool")
  if (s.includes(MCP_SKILL_SEPARATOR) || t.includes(MCP_SKILL_SEPARATOR)) {
    throw new Error("server / tool 名不能包含 ':'")
  }
  return `${s}${MCP_SKILL_SEPARATOR}${t}`
}

/** 判断一个技能名是否来自 MCP（含分隔符且两侧非空）。 */
export function isMcpSkillName(name: string): boolean {
  return splitMcpSkillName(name) !== undefined
}

/** 拆解 `server:tool`；非法返回 undefined。 */
export function splitMcpSkillName(name: string): { server: string; tool: string } | undefined {
  const index = name.indexOf(MCP_SKILL_SEPARATOR)
  if (index <= 0 || index === name.length - 1) return undefined
  return { server: name.slice(0, index), tool: name.slice(index + 1) }
}

/** 把 MCP 工具清单转成技能清单项（供斜杠菜单合并展示）。 */
export function mcpToolsToSkills(
  server: string,
  tools: readonly { name: string; description?: string }[],
): Array<{ name: string; description: string; source: "mcp"; server: string }> {
  return tools.map((tool) => ({
    name: mcpSkillName(server, tool.name),
    description: tool.description ?? `MCP 工具 ${server}:${tool.name}`,
    source: "mcp" as const,
    server,
  }))
}
