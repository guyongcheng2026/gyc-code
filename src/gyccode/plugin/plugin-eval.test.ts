// P2-3 plugin eval：bun test 输出解析 + 评分 + 报告
import { describe, expect, it } from "bun:test"
import { formatEvalReport, gradeEval, parseTestSummary } from "./plugin-eval"

describe("parseTestSummary", () => {
  it("解析 pass / fail 汇总", () => {
    expect(parseTestSummary(" 42 pass\n 0 fail\nRan 42 tests")).toEqual({ pass: 42, fail: 0, total: 42 })
    expect(parseTestSummary(" 7 pass\n 3 fail")).toEqual({ pass: 7, fail: 3, total: 10 })
  })

  it("仅 fail 行也可解析", () => {
    expect(parseTestSummary("0 pass\n2 fail")).toEqual({ pass: 0, fail: 2, total: 2 })
  })

  it("无匹配返回 undefined", () => {
    expect(parseTestSummary("no tests here")).toBeUndefined()
  })
})

describe("gradeEval", () => {
  it("零失败为 pass", () => {
    expect(gradeEval({ pass: 10, fail: 0, total: 10 })).toEqual({ grade: "pass", score: 1 })
  })

  it("通过率 ≥80% 为 warn", () => {
    expect(gradeEval({ pass: 8, fail: 2, total: 10 }).grade).toBe("warn")
    expect(gradeEval({ pass: 8, fail: 2, total: 10 }).score).toBeCloseTo(0.8, 6)
  })

  it("通过率 <80% 或空为 fail", () => {
    expect(gradeEval({ pass: 5, fail: 5, total: 10 }).grade).toBe("fail")
    expect(gradeEval(undefined).grade).toBe("fail")
    expect(gradeEval({ pass: 0, fail: 0, total: 0 }).grade).toBe("fail")
  })
})

describe("formatEvalReport", () => {
  it("包含通过率与等级", () => {
    const text = formatEvalReport("demo-plugin", { pass: 9, fail: 1, total: 10 })
    expect(text).toContain("demo-plugin")
    expect(text).toContain("90%")
    expect(text).toContain("warn")
  })

  it("无测试时明确提示", () => {
    expect(formatEvalReport("empty", undefined)).toContain("未发现可执行的测试")
  })
})
