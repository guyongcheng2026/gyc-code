import { describe, expect, test } from "bun:test"
import { applyCachePolicy, resolveCacheRetention, retentionToPolicy } from "./cache-policy"
import { LLMRequest } from "./schema/messages"
import { Model } from "./schema/options"
import { PROMPT_CACHE_KEY_MAX_LENGTH, clampCacheKey } from "../gyccode/provider/transform.options"

function req(input: { cache?: LLMRequest["cache"] } = {}): LLMRequest {
  return {
    model: new Model({ id: "m" as never, provider: "p" as never, route: { id: "anthropic-messages" } as never }),
    cache: input.cache,
    tools: [{ name: "t1", description: "d", inputSchema: { type: "object" } }],
    system: [{ type: "text", text: "sys" }],
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  } as unknown as LLMRequest
}

describe("resolveCacheRetention", () => {
  test("显式值优先于环境变量", () => {
    expect(resolveCacheRetention("long", { GYCCODE_CACHE_RETENTION: "short" })).toBe("long")
  })
  test("缺省读环境变量", () => {
    expect(resolveCacheRetention(undefined, { GYCCODE_CACHE_RETENTION: "long" })).toBe("long")
    expect(resolveCacheRetention(undefined, { GYCCODE_CACHE_RETENTION: "none" })).toBe("none")
  })
  test("非法值视为未设置", () => {
    expect(resolveCacheRetention("bogus", {})).toBeUndefined()
    expect(resolveCacheRetention(undefined, { GYCCODE_CACHE_RETENTION: "bogus" })).toBeUndefined()
  })
})

describe("retentionToPolicy", () => {
  test("none → 不放断点；short/long → 对应 TTL", () => {
    const base = { tools: true, system: true }
    expect(retentionToPolicy("none", base)).toEqual({})
    expect(retentionToPolicy("short", base)).toEqual({ tools: true, system: true, ttlSeconds: 300 })
    expect(retentionToPolicy("long", base)).toEqual({ tools: true, system: true, ttlSeconds: 3600 })
    expect(retentionToPolicy(undefined, base)).toEqual(base)
  })
})

describe("applyCachePolicy 与 retention", () => {
  test("object form 带 retention=long → 断点 ttl 1 小时", () => {
    const out = applyCachePolicy(req({ cache: { tools: true, system: true, retention: "long" } }))
    expect(out.tools.at(-1)!.cache!.ttlSeconds).toBe(3600)
  })
  test("retention=none → 零断点", () => {
    const out = applyCachePolicy(req({ cache: { tools: true, system: true, retention: "none" } }))
    expect(out.tools.filter((t) => t.cache !== undefined).length).toBe(0)
    expect(out.system.filter((p) => p.cache !== undefined).length).toBe(0)
  })
  test("未声明 retention 时行为不变（auto 布局）", () => {
    const out = applyCachePolicy(req())
    expect(out.tools.at(-1)!.cache).toBeDefined()
    expect(out.tools.at(-1)!.cache!.ttlSeconds).toBeUndefined()
  })
})

describe("clampCacheKey", () => {
  test("超长 key 截断到 64 字符", () => {
    const long = "s".repeat(100)
    expect(clampCacheKey(long).length).toBe(PROMPT_CACHE_KEY_MAX_LENGTH)
  })
  test("未超长原样返回", () => {
    expect(clampCacheKey("abc")).toBe("abc")
  })
})
