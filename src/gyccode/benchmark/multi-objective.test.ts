import { describe, it, expect } from "bun:test"

// 多目标持续评估（技术/业务/财务）+ 反 Goodhart 机制。
// 纯逻辑测试，不依赖实际 LLM 调用，可在 CI 中稳定运行。

export type KpiName = string

export interface TechnicalKpi {
  taskCompletionRate: number // 0..1
  toolCallEfficiency: number // 0..1，成功工具调用 / 总工具调用
}

export interface BusinessKpi {
  goalCompletion: number // 0..1，用户既定目标完成度
}

export interface FinancialKpi {
  costUsd: number // >=0，单次/单任务成本
  costUsdPerStep: number // >=0
}

export interface EvaluationResult {
  technical: TechnicalKpi
  business: BusinessKpi
  financial: FinancialKpi
  /** 综合评分（0..1），财务项取倒数归一化后参与。 */
  score: number
  /** 反 Goodhart 触发的警告：单一指标优化而另一指标显著下降。 */
  goodhartWarnings: string[]
}

/** 技术指标：任务完成率与工具调用效率均越高越好。 */
function technicalScore(k: TechnicalKpi): number {
  return (k.taskCompletionRate + k.toolCallEfficiency) / 2
}

/** 业务指标：目标完成度越高越好。 */
function businessScore(k: BusinessKpi): number {
  return k.goalCompletion
}

/** 财务指标：成本越低越好；以指数衰减映射到 0..1，成本为 0 时得 1。 */
function financialScore(k: FinancialKpi): number {
  return Math.exp(-k.costUsdPerStep)
}

/** 综合评分：三目标等权重。 */
function overallScore(t: TechnicalKpi, b: BusinessKpi, f: FinancialKpi): number {
  return (technicalScore(t) + businessScore(b) + financialScore(f)) / 3
}

/**
 * 反 Goodhart 检测：对比两次评估结果，若某目标显著提升而另一目标显著下降，
 * 则认为优化可能过度拟合单一指标，发出警告而非自动通过。
 */
function detectGoodhart(
  previous: EvaluationResult,
  current: EvaluationResult,
  threshold = 0.15,
): string[] {
  const warnings: string[] = []
  const deltaTechnical = technicalScore(current.technical) - technicalScore(previous.technical)
  const deltaBusiness = businessScore(current.business) - businessScore(previous.business)
  const deltaFinancial = financialScore(current.financial) - financialScore(previous.financial)

  if (deltaTechnical > threshold && deltaBusiness < -threshold) {
    warnings.push(
      `技术指标提升 ${(deltaTechnical * 100).toFixed(1)}% 但业务完成度下降 ${(
        (-deltaBusiness) * 100
      ).toFixed(1)}%，疑似过度拟合技术指标`,
    )
  }
  if (deltaBusiness > threshold && deltaFinancial < -threshold) {
    warnings.push(
      `业务完成度提升 ${(deltaBusiness * 100).toFixed(1)}% 但单步成本上升 ${(
        (-deltaFinancial) * 100
      ).toFixed(1)}%，疑似以成本换取业务结果`,
    )
  }
  if (deltaFinancial > threshold && deltaTechnical < -threshold) {
    warnings.push(
      `成本下降 ${(deltaFinancial * 100).toFixed(1)}% 但技术效率下降 ${(
        (-deltaTechnical) * 100
      ).toFixed(1)}%，疑似以牺牲技术质量降低成本`,
    )
  }
  return warnings
}

export function evaluateMultiObjective(
  technical: TechnicalKpi,
  business: BusinessKpi,
  financial: FinancialKpi,
  previous?: EvaluationResult,
): EvaluationResult {
  const result: EvaluationResult = {
    technical,
    business,
    financial,
    score: overallScore(technical, business, financial),
    goodhartWarnings: [],
  }
  if (previous) {
    result.goodhartWarnings = detectGoodhart(previous, result)
  }
  return result
}

describe("multi-objective evaluation", () => {
  it("computes overall score from three KPIs", () => {
    const result = evaluateMultiObjective(
      { taskCompletionRate: 1, toolCallEfficiency: 1 },
      { goalCompletion: 1 },
      { costUsd: 0, costUsdPerStep: 0 },
    )
    expect(result.score).toBe(1)
  })

  it("financial score decays with cost per step", () => {
    const free = financialScore({ costUsd: 0, costUsdPerStep: 0 })
    const costly = financialScore({ costUsd: 100, costUsdPerStep: 10 })
    expect(free).toBe(1)
    expect(costly).toBeLessThan(free)
    expect(costly).toBeGreaterThan(0)
  })

  it("detects Goodhart: technical up, business down", () => {
    const previous = evaluateMultiObjective(
      { taskCompletionRate: 0.5, toolCallEfficiency: 0.5 },
      { goalCompletion: 0.9 },
      { costUsd: 0, costUsdPerStep: 1 },
    )
    const current = evaluateMultiObjective(
      { taskCompletionRate: 0.95, toolCallEfficiency: 0.95 },
      { goalCompletion: 0.5 },
      { costUsd: 0, costUsdPerStep: 1 },
      previous,
    )
    expect(current.goodhartWarnings.length).toBeGreaterThan(0)
    expect(current.goodhartWarnings[0]).toContain("技术指标提升")
  })

  it("no warning when all indicators improve together", () => {
    const previous = evaluateMultiObjective(
      { taskCompletionRate: 0.5, toolCallEfficiency: 0.5 },
      { goalCompletion: 0.5 },
      { costUsd: 0, costUsdPerStep: 1 },
    )
    const current = evaluateMultiObjective(
      { taskCompletionRate: 0.8, toolCallEfficiency: 0.8 },
      { goalCompletion: 0.8 },
      { costUsd: 0, costUsdPerStep: 0.5 },
      previous,
    )
    expect(current.goodhartWarnings).toEqual([])
  })
})
