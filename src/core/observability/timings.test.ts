import { afterEach, describe, expect, test } from "bun:test"
import { markTiming, measureTiming, reportTimings, resetTimings, timingEnabled } from "./timings"

const prev = process.env.GYCCODE_TIMING
afterEach(() => {
  if (prev === undefined) delete process.env.GYCCODE_TIMING
  else process.env.GYCCODE_TIMING = prev
  resetTimings()
})

describe("timingEnabled", () => {
  test("仅 1/true 开启，其余关闭", () => {
    delete process.env.GYCCODE_TIMING
    expect(timingEnabled()).toBe(false)
    process.env.GYCCODE_TIMING = "0"
    expect(timingEnabled()).toBe(false)
    process.env.GYCCODE_TIMING = "false"
    expect(timingEnabled()).toBe(false)
    process.env.GYCCODE_TIMING = "1"
    expect(timingEnabled()).toBe(true)
    process.env.GYCCODE_TIMING = "true"
    expect(timingEnabled()).toBe(true)
  })
})

describe("计时打点与报告", () => {
  test("关闭时为空操作且报告为空串", () => {
    delete process.env.GYCCODE_TIMING
    markTiming("main", "boot")
    expect(reportTimings()).toBe("")
  })

  test("开启后按 namespace 汇总并降序输出", () => {
    process.env.GYCCODE_TIMING = "1"
    markTiming("main", "fast", 1)
    markTiming("main", "slow", 10)
    markTiming("extensions", "ext", 5)
    const report = reportTimings()
    expect(report).toContain("[timing:main]")
    expect(report).toContain("[timing:extensions]")
    expect(report).toContain("slow: 10.0ms")
    expect(report.indexOf("slow")).toBeLessThan(report.indexOf("fast"))
  })

  test("同一 label 多次打点累加", () => {
    process.env.GYCCODE_TIMING = "1"
    markTiming("main", "x", 2)
    markTiming("main", "x", 3)
    expect(reportTimings()).toContain("x: 5.0ms")
  })

  test("measureTiming 返回结果并记录耗时", async () => {
    process.env.GYCCODE_TIMING = "1"
    const value = await measureTiming("main", "work", () => 42)
    expect(value).toBe(42)
    expect(reportTimings()).toContain("work:")
  })

  test("measureTiming 关闭时同样返回结果", async () => {
    delete process.env.GYCCODE_TIMING
    expect(await measureTiming("main", "work", () => "ok")).toBe("ok")
  })
})
