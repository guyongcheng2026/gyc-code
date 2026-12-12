import { describe, expect, test } from "bun:test"
import { buildLearningGraph, formatLearningGraph } from "./graph"
import type { SkillUsageTable } from "./usage"

const usage: SkillUsageTable = {
  "gateway-ops": { origin: "agent", state: "active", pinned: true, useCount: 3, viewCount: 1, patchCount: 0, createdAt: 1, lastActivityAt: 2 },
}

describe("buildLearningGraph", () => {
  test("记忆与技能词面重叠时连边", () => {
    const graph = buildLearningGraph({
      skills: [{ name: "gateway-ops", description: "Operate weixin gateway", body: "restart gateway polling" }],
      usage,
      memories: [{ key: "m1", value: "weixin gateway restart requires lock" }],
    })
    expect(graph.nodes.length).toBe(2)
    expect(graph.edges.length).toBe(1)
    expect(graph.edges[0]!.from).toBe("memory:m1")
    expect(graph.edges[0]!.to).toBe("skill:gateway-ops")
    expect(graph.edges[0]!.shared).toContain("gateway")
  })

  test("无重叠时不连边", () => {
    const graph = buildLearningGraph({
      skills: [{ name: "gateway-ops", description: "Operate weixin gateway", body: "" }],
      usage,
      memories: [{ key: "m2", value: "unrelated cooking recipe" }],
    })
    expect(graph.edges).toEqual([])
  })

  test("虚词与短词不参与关联", () => {
    const graph = buildLearningGraph({
      skills: [{ name: "demo", description: "the and for with", body: "" }],
      usage: {},
      memories: [{ key: "m3", value: "the and for with" }],
    })
    expect(graph.edges).toEqual([])
  })

  test("每条记忆连边数受 maxEdgesPerMemory 限制", () => {
    const skills = Array.from({ length: 5 }, (_, i) => ({
      name: `skill-${i}`,
      description: "alpha beta gamma",
      body: "",
    }))
    const graph = buildLearningGraph({
      skills,
      usage: {},
      memories: [{ key: "m4", value: "alpha beta gamma" }],
      maxEdgesPerMemory: 2,
    })
    expect(graph.edges.length).toBe(2)
  })

  test("节点带上技能状态与 pinned/用量", () => {
    const graph = buildLearningGraph({
      skills: [{ name: "gateway-ops", description: "x", body: "" }],
      usage,
      memories: [],
    })
    const node = graph.nodes.find((n) => n.kind === "skill")!
    expect(node.state).toBe("active")
    expect(node.pinned).toBe(true)
    expect(node.useCount).toBe(3)
  })
})

describe("formatLearningGraph", () => {
  test("输出包含三个分区与统计", () => {
    const graph = buildLearningGraph({
      skills: [{ name: "gateway-ops", description: "Operate gateway", body: "" }],
      usage,
      memories: [{ key: "m1", value: "gateway restart" }],
    })
    const text = formatLearningGraph(graph)
    expect(text).toContain("学习图谱：技能 1 · 记忆 1")
    expect(text).toContain("技能：")
    expect(text).toContain("记忆：")
    expect(text).toContain("关联（记忆 → 技能）：")
    expect(text).toContain("pinned")
  })

  test("空图谱给出「无」占位", () => {
    const text = formatLearningGraph(buildLearningGraph({ skills: [], usage: {}, memories: [] }))
    expect(text).toContain("（无）")
  })
})
