import { describe, expect, test } from "bun:test"
import {
  CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY,
  CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS,
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  getCacheWarmingMaxAgeMs,
  getCacheWarmingRequestOptions,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
  type CacheWarmingPrice,
} from "./cache-warmer"

const price: CacheWarmingPrice = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }

describe("getCacheWarmingDelayMs", () => {
  test("TTL 的 90% 处刷新并留 10s 余量", () => {
    expect(getCacheWarmingDelayMs(60_000)).toBe(50_000)
    expect(getCacheWarmingDelayMs(3_600_000)).toBe(3_240_000)
  })
  test("TTL ≤10s 不预热（刷新窗比请求还短）", () => {
    expect(getCacheWarmingDelayMs(10_000)).toBeUndefined()
    expect(getCacheWarmingDelayMs(5_000)).toBeUndefined()
    expect(getCacheWarmingDelayMs(undefined)).toBeUndefined()
  })
})

describe("getPromptCacheTtlMs", () => {
  test("按档位取寿命；none 或未声明返回 undefined", () => {
    expect(getPromptCacheTtlMs({ retention: "short", shortSeconds: 300 })).toBe(300_000)
    expect(getPromptCacheTtlMs({ retention: "long", shortSeconds: 300, longSeconds: 3600 })).toBe(3_600_000)
    expect(getPromptCacheTtlMs({ retention: "none" })).toBeUndefined()
    expect(getPromptCacheTtlMs(undefined)).toBeUndefined()
  })
})

describe("isCacheWarmingReplayable", () => {
  test("非 Anthropic 或无 reasoning → 可重放", () => {
    expect(isCacheWarmingReplayable(undefined)).toBe(true)
    expect(isCacheWarmingReplayable({ api: "openai-compatible" })).toBe(true)
    expect(isCacheWarmingReplayable({ api: "anthropic-messages" })).toBe(true)
  })
  test("Anthropic budget thinking → 不可重放；adaptive thinking → 可重放", () => {
    expect(isCacheWarmingReplayable({ api: "anthropic-messages", reasoning: true })).toBe(false)
    expect(
      isCacheWarmingReplayable({ api: "anthropic-messages", reasoning: true, forceAdaptiveThinking: true }),
    ).toBe(true)
  })
})

describe("getCacheWarmingRequestOptions", () => {
  test("输出压到 1 token、不重试、不推进 provider 线程", () => {
    expect(getCacheWarmingRequestOptions()).toEqual({
      maxTokens: 1,
      disableContinuation: true,
      maxRetries: 0,
    })
  })
})

describe("evaluateCacheWarming", () => {
  test("streaming 相位续跑概率为 1，期望节省为 missCost − warmCost", () => {
    const d = evaluateCacheWarming({ promptTokens: 100_000, price, phase: "streaming" })
    expect(d.continuationProbability).toBe(1)
    expect(d.economicsAvailable).toBe(true)
    expect(d.expectedSavings).toBeCloseTo(d.missCost - d.warmCost, 10)
    expect(d.action).toBe("warm")
  })

  test("idle 相位续跑概率为 0.15，可能不划算", () => {
    const d = evaluateCacheWarming({ promptTokens: 100_000, price, phase: "idle" })
    expect(d.continuationProbability).toBe(CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY)
  })

  test("低于 0.05 美元阈值 → stop", () => {
    const cheap: CacheWarmingPrice = { input: 0.1, output: 0.1, cacheRead: 0.01, cacheWrite: 0.1 }
    const d = evaluateCacheWarming({ promptTokens: 1000, price: cheap, phase: "idle" })
    expect(d.expectedSavings).toBeLessThan(CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS)
    expect(d.action).toBe("stop")
  })

  test("价格或 token 未知 → economicsAvailable=false", () => {
    const d = evaluateCacheWarming({ promptTokens: 0, price, phase: "streaming" })
    expect(d.economicsAvailable).toBe(false)
  })
})

describe("getCacheWarmingMaxAgeMs", () => {
  test("idle 视野短于 streaming", () => {
    expect(getCacheWarmingMaxAgeMs("idle")).toBeLessThan(getCacheWarmingMaxAgeMs("streaming"))
  })
})
