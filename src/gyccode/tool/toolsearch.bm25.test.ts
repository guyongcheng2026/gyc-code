import { describe, expect, test } from "bun:test"
import { bm25Scores, searchTools, type SearchToolSource } from "./toolsearch"

const tools: SearchToolSource[] = [
  { id: "bash", description: "Execute a shell command in the workspace" },
  { id: "read", description: "Read a file from the filesystem and return its content" },
  { id: "k8s_apply", description: "Apply a kubernetes manifest to a cluster" },
  { id: "grep", description: "Search file contents with a regular expression" },
]

describe("bm25Scores", () => {
  test("空 query 全部为 0", () => {
    expect(bm25Scores("", ["a b", "c d"])).toEqual([0, 0])
  })

  test("稀有词得分高于常见词（IDF 生效）", () => {
    const docs = ["file read write", "kubernetes manifest cluster"]
    const scores = bm25Scores("kubernetes", docs)
    expect(scores[1]).toBeGreaterThan(scores[0]!)
  })

  test("未出现的词得分为 0", () => {
    expect(bm25Scores("zzzz", ["a b c"])).toEqual([0])
  })

  test("命中词得分大于 0", () => {
    expect(bm25Scores("kubernetes", ["a kubernetes b"])[0]!).toBeGreaterThan(0)
  })
})

describe("searchTools 与 BM25 融合", () => {
  test("精确 select 优先且不受 BM25 影响", () => {
    expect(searchTools("select:bash,k8s_apply", tools, 5)).toEqual(["bash", "k8s_apply"])
  })

  test("关键词检索仍能命中（不回退既有能力）", () => {
    const hits = searchTools("kubernetes manifest", tools, 5)
    expect(hits).toContain("k8s_apply")
  })

  test("id 精确匹配仍排最前", () => {
    const hits = searchTools("bash", tools, 5)
    expect(hits[0]).toBe("bash")
  })

  test("无匹配返回空数组", () => {
    expect(searchTools("zzzzqqq", tools, 5)).toEqual([])
  })

  test("maxResults 生效", () => {
    expect(searchTools("file read search execute", tools, 2).length).toBeLessThanOrEqual(2)
  })
})
