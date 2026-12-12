import { describe, expect, test } from "bun:test"
import { CacheWarmingScheduler } from "./cache-warming-scheduler"
import type { CacheWarmingPrice } from "./cache-warmer"

const price: CacheWarmingPrice = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }

function harness(mode: "off" | "streaming" | "idle") {
  const timers: Array<{ fn: () => void; ms: number }> = []
  const scheduler = new CacheWarmingScheduler({
    mode,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms })
      return timers.length - 1
    },
    clearTimer: () => {},
  })
  const replayed: Array<{ maxTokens: number; maxRetries: number }> = []
  const request = {
    promptTokens: 100_000,
    ttlMs: 3_600_000,
    price,
    replay: async (options: { maxTokens: number; maxRetries: number }) => {
      replayed.push({ maxTokens: options.maxTokens, maxRetries: options.maxRetries })
    },
  }
  return { scheduler, timers, replayed, request }
}

describe("CacheWarmingScheduler", () => {
  test("off → 不调度", () => {
    const h = harness("off")
    const out = h.scheduler.schedule(h.request)
    expect(out.scheduled).toBe(false)
    expect(out.reason).toBe("disabled")
    expect(h.timers.length).toBe(0)
  })

  test("streaming 且划算 → 按 TTL 的 90% 排定并可重放", async () => {
    const h = harness("streaming")
    const out = h.scheduler.schedule(h.request)
    expect(out.scheduled).toBe(true)
    expect(out.reason).toBe("scheduled")
    expect(out.delayMs).toBe(3_240_000)
    expect(h.timers.length).toBe(1)
    h.timers[0]!.fn()
    await Promise.resolve()
    expect(h.replayed.length).toBe(1)
    expect(h.replayed[0]!.maxTokens).toBe(1)
    expect(h.replayed[0]!.maxRetries).toBe(0)
  })

  test("无可用 TTL → 不调度", () => {
    const h = harness("streaming")
    const out = h.scheduler.schedule({ ...h.request, ttlMs: undefined })
    expect(out.reason).toBe("no-ttl")
  })

  test("TTL 过短 → 不调度", () => {
    const h = harness("streaming")
    const out = h.scheduler.schedule({ ...h.request, ttlMs: 5_000 })
    expect(out.reason).toBe("ttl-too-short")
  })

  test("不可重放（budget thinking）→ 不调度", () => {
    const h = harness("streaming")
    const out = h.scheduler.schedule({ ...h.request, replayable: false })
    expect(out.reason).toBe("not-replayable")
  })

  test("经济性不划算 → 不调度", () => {
    const h = harness("idle")
    const cheap: CacheWarmingPrice = { input: 0.1, output: 0.1, cacheRead: 0.01, cacheWrite: 0.1 }
    const out = h.scheduler.schedule({ ...h.request, price: cheap })
    expect(out.scheduled).toBe(false)
    expect(out.reason).toBe("not-worth-it")
    expect(h.timers.length).toBe(0)
  })

  test("无价格信息 → 不调度", () => {
    const h = harness("streaming")
    const out = h.scheduler.schedule({ ...h.request, price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })
    expect(out.reason).toBe("no-price")
  })

  test("cancel 取消未到期的预热", () => {
    const h = harness("streaming")
    h.scheduler.schedule(h.request)
    h.scheduler.cancel()
    expect(h.timers.length).toBe(1)
  })
})
