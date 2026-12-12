// 学习图谱：把「自建技能 + 记忆」渲染成可读的关联视图（对齐 hermes learning_graph）。
// 节点：技能（名称 / 状态 / pinned / 用量）+ 记忆条目（key + 摘要）。
// 边：记忆 → 技能 的词面重叠（同一 token 同时出现于两侧，至少 2 个才连边）。
// 纯函数模块：不做 I/O，输入由调用方注入，便于单测。
import type { SkillUsageTable } from "./usage"

export interface GraphNode {
  id: string
  kind: "skill" | "memory"
  label: string
  detail?: string
  state?: string
  pinned?: boolean
  useCount?: number
}

export interface GraphEdge {
  from: string
  to: string
  kind: "lexical"
  shared: string[]
}

export interface LearningGraph {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

/** 常见虚词不参与关联判定，否则几乎每条记忆都会和每个技能连上。 */
const STOP_WORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "when", "use", "using", "used",
  "a", "an", "of", "to", "in", "on", "is", "are", "be", "it", "as", "at", "by", "or", "not",
  "do", "does", "if", "then", "than", "so", "such", "can", "will", "should", "must", "may",
  "you", "your", "we", "our", "they", "their", "all", "any", "each", "how", "what", "which",
])

function tokenize(text: string): Set<string> {
  const out = new Set<string>()
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}_-]+/u)) {
    if (raw.length < 3 || STOP_WORDS.has(raw)) continue
    out.add(raw)
  }
  return out
}

export interface BuildGraphInput {
  readonly skills: readonly { name: string; description: string; body: string }[]
  readonly usage: SkillUsageTable
  readonly memories: readonly { key: string; value: string }[]
  /** 每条记忆最多连出多少条边（默认 3），防止高重叠记忆刷屏 */
  readonly maxEdgesPerMemory?: number
}

export function buildLearningGraph(input: BuildGraphInput): LearningGraph {
  const nodes: GraphNode[] = []
  const skillTokens = new Map<string, Set<string>>()

  for (const skill of input.skills) {
    const entry = input.usage[skill.name]
    nodes.push({
      id: `skill:${skill.name}`,
      kind: "skill",
      label: skill.name,
      detail: skill.description,
      state: entry?.state,
      pinned: entry?.pinned,
      useCount: entry?.useCount,
    })
    skillTokens.set(skill.name, tokenize(`${skill.name} ${skill.description} ${skill.body}`))
  }

  const maxEdges = input.maxEdgesPerMemory ?? 3
  const edges: GraphEdge[] = []

  for (const memory of input.memories) {
    nodes.push({
      id: `memory:${memory.key}`,
      kind: "memory",
      label: memory.key,
      detail: memory.value.slice(0, 80),
    })
    const memTokens = tokenize(memory.value)
    const scored: Array<{ name: string; shared: string[] }> = []
    for (const [name, tokens] of skillTokens) {
      const shared = [...memTokens].filter((token) => tokens.has(token))
      if (shared.length >= 2) scored.push({ name, shared })
    }
    scored.sort((a, b) => b.shared.length - a.shared.length || (a.name < b.name ? -1 : 1))
    for (const hit of scored.slice(0, maxEdges)) {
      edges.push({ from: `memory:${memory.key}`, to: `skill:${hit.name}`, kind: "lexical", shared: hit.shared })
    }
  }

  return { nodes, edges }
}

export function formatLearningGraph(graph: LearningGraph): string {
  const skills = graph.nodes.filter((node) => node.kind === "skill")
  const memories = graph.nodes.filter((node) => node.kind === "memory")
  const lines: string[] = []

  lines.push(`学习图谱：技能 ${skills.length} · 记忆 ${memories.length} · 关联 ${graph.edges.length}`)
  lines.push("")
  lines.push("技能：")
  if (skills.length === 0) lines.push("  （无）")
  for (const node of skills) {
    const flags = [
      node.state,
      node.pinned ? "pinned" : undefined,
      node.useCount !== undefined ? `use ${node.useCount}` : undefined,
    ]
      .filter((flag): flag is string => flag !== undefined)
      .join(" · ")
    lines.push(`  - ${node.label}${flags ? ` [${flags}]` : ""}${node.detail ? `：${node.detail}` : ""}`)
  }

  lines.push("")
  lines.push("记忆：")
  if (memories.length === 0) lines.push("  （无）")
  for (const node of memories) {
    lines.push(`  - ${node.label}${node.detail ? `：${node.detail.replace(/\n/g, " ")}` : ""}`)
  }

  lines.push("")
  lines.push("关联（记忆 → 技能）：")
  if (graph.edges.length === 0) lines.push("  （无）")
  for (const edge of graph.edges) {
    lines.push(`  - ${edge.from} → ${edge.to}（重叠：${edge.shared.join(", ")}）`)
  }

  return lines.join("\n")
}
