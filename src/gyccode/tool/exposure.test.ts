import { describe, expect, test } from "bun:test"
import {
  ALL_TOOL_EXPOSURES,
  DEFAULT_TOOL_EXPOSURE,
  getToolExposure,
  isDirectlyCallable,
  isModelVisible,
  isSearchable,
  listToolExposures,
  setToolExposure,
} from "./exposure"
import { searchTools, type SearchToolSource } from "./toolsearch"

describe("tool exposure", () => {
  test("未登记的工具默认为 direct", () => {
    expect(getToolExposure("unknown_tool")).toBe(DEFAULT_TOOL_EXPOSURE)
    expect(DEFAULT_TOOL_EXPOSURE).toBe("direct")
  })

  test("登记后可查回", () => {
    setToolExposure("demo_tool", "deferred")
    expect(getToolExposure("demo_tool")).toBe("deferred")
    expect(listToolExposures().demo_tool).toBe("deferred")
  })

  test("五层语义判定", () => {
    expect(isModelVisible("direct")).toBe(true)
    expect(isModelVisible("model-only")).toBe(true)
    expect(isModelVisible("codemode")).toBe(false)
    expect(isModelVisible("deferred")).toBe(false)
    expect(isModelVisible("hidden")).toBe(false)
    expect(isSearchable("hidden")).toBe(false)
    expect(isSearchable("deferred")).toBe(true)
    expect(isDirectlyCallable("direct")).toBe(true)
    expect(isDirectlyCallable("deferred")).toBe(false)
    expect(ALL_TOOL_EXPOSURES.length).toBe(5)
  })
})

describe("searchTools 分层检索", () => {
  const tools: SearchToolSource[] = [
    { id: "bash", description: "execute command" },
    { id: "k8s_apply", description: "apply kubernetes manifest", exposure: "deferred" },
    { id: "secret_tool", description: "internal secret helper", exposure: "hidden" },
  ]

  test("默认：hidden 不进语料，deferred 仍可被检索到", () => {
    const hits = searchTools("kubernetes manifest", tools, 5)
    expect(hits).toContain("k8s_apply")
    expect(hits).not.toContain("secret_tool")
  })

  test("显式 layers：只在该层内检索", () => {
    const hits = searchTools("kubernetes manifest", tools, 5, { layers: ["direct"] })
    expect(hits).not.toContain("k8s_apply")
    const deferredHits = searchTools("kubernetes manifest", tools, 5, { layers: ["deferred"] })
    expect(deferredHits).toEqual(["k8s_apply"])
  })

  test("select: 显式指定不受层过滤限制", () => {
    expect(searchTools("select:secret_tool", tools, 5)).toEqual(["secret_tool"])
  })

  test("行为默认不变：全部 direct 时结果与改造前一致", () => {
    const plain = tools.map(({ id, description }) => ({ id, description }))
    expect(searchTools("bash", plain, 5)).toEqual(searchTools("bash", tools, 5))
  })
})
