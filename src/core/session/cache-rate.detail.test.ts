import { describe, expect, test } from "bun:test"
import { classifyMissDetailed, CACHE_WINDOW_MS, type PerMessageRow } from "./cache-rate"

const row = (time: number, total: number, cached: number, model?: string): PerMessageRow => ({
  time,
  total,
  cached,
  model,
})

describe("classifyMissDetailed", () => {
  test("无 miss 时返回 null", () => {
    expect(classifyMissDetailed(undefined, row(1, 100, 100))).toBeNull()
    expect(classifyMissDetailed(row(1, 100, 100), row(2, 200, 200))).toBeNull()
  })

  test("间隔超过缓存窗口 → window-expiry，idleMs 为真实间隔", () => {
    const gap = CACHE_WINDOW_MS + 1_000
    const d = classifyMissDetailed(row(1_000, 100, 100), row(1_000 + gap, 200, 10))
    expect(d).not.toBeNull()
    expect(d!.idleMs).toBe(gap)
    expect(d!.cause).toBe("window-expiry")
  })

  test("间隔在窗口内却近乎全 miss → drift", () => {
    const d = classifyMissDetailed(row(1_000, 100, 100), row(2_000, 200, 10))
    expect(d!.cause).toBe("drift")
    expect(d!.idleMs).toBe(1_000)
  })

  test("modelChanged 标记换模型", () => {
    const d = classifyMissDetailed(row(1_000, 100, 100, "m1"), row(2_000, 200, 10, "m2"))
    expect(d!.modelChanged).toBe(true)
    const same = classifyMissDetailed(row(1_000, 100, 100, "m1"), row(2_000, 200, 10, "m1"))
    expect(same!.modelChanged).toBe(false)
  })

  test("missedCost 按未命中 token 与价差折算（美元）", () => {
    const d = classifyMissDetailed(row(1_000, 100, 100), row(2_000, 10_000, 0), {
      price: { input: 3, cacheRead: 0.3, cacheWrite: 0.3 },
    })
    expect(d!.missedCost).toBeCloseTo((3 - 0.3) * 10_000 / 1_000_000, 10)
  })

  test("缓存写价不低于全量价时 missedCost 不为负", () => {
    const d = classifyMissDetailed(row(1_000, 100, 100), row(2_000, 10_000, 0), {
      price: { input: 3, cacheRead: 0.3, cacheWrite: 3.75 },
    })
    expect(d!.missedCost).toBe(0)
  })

  test("未提供价目表时 missedCost 为 undefined", () => {
    const d = classifyMissDetailed(row(1_000, 100, 100), row(2_000, 10_000, 0))
    expect(d!.missedCost).toBeUndefined()
  })
})
