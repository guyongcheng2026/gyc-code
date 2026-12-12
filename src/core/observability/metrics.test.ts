import { describe, expect, test } from "bun:test"
import { createMetricsStore, getMetricsStore, NOOP_METRICS, setMetricsStore } from "./metrics"

describe("metrics store", () => {
  test("counter 递增并可按名查询", () => {
    const m = createMetricsStore()
    m.increment("cache.miss")
    m.increment("cache.miss")
    expect(m.query("cache.miss")[0]!.value).toBe(2)
    expect(m.query("other")).toEqual([])
  })

  test("tags 区分同名指标的来源", () => {
    const m = createMetricsStore()
    m.increment("cache.miss", 1, { cause: "window-expiry" })
    m.increment("cache.miss", 1, { cause: "drift" })
    const samples = m.query("cache.miss")
    expect(samples.length).toBe(2)
    expect(samples.map((s) => s.tags?.cause).sort()).toEqual(["drift", "window-expiry"])
  })

  test("gauge 保留最新值", () => {
    const m = createMetricsStore()
    m.gauge("render.fps", 30)
    m.gauge("render.fps", 60)
    expect(m.query("render.fps")[0]!.value).toBe(60)
  })

  test("histogram 记录总和与观测数", () => {
    const m = createMetricsStore()
    m.observe("latency", 5)
    m.observe("latency", 15)
    const all = m.query("latency")
    expect(all.find((s) => s.name === "latency")!.value).toBe(20)
    expect(all.find((s) => s.name === "latency_count")!.value).toBe(2)
  })

  test("define 记录口径，reset 清空样本", () => {
    const m = createMetricsStore()
    m.define({ name: "cache.miss", kind: "counter", description: "缓存未命中次数" })
    expect(m.definitions()[0]!.description).toBe("缓存未命中次数")
    m.increment("cache.miss")
    m.reset()
    expect(m.query("cache.miss")).toEqual([])
  })

  test("NOOP 默认零开销且查询为空", () => {
    NOOP_METRICS.increment("x")
    NOOP_METRICS.observe("x", 1)
    expect(NOOP_METRICS.query()).toEqual([])
  })

  test("全局 store 可替换", () => {
    const prev = getMetricsStore()
    const next = createMetricsStore()
    setMetricsStore(next)
    expect(getMetricsStore()).toBe(next)
    setMetricsStore(prev)
  })
})
