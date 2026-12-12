// P2-3 plugin eval（对标 Claude Code `claude plugin eval`）：
// 对插件跑测试集并把 bun test 输出解析为可比较的评分，供安装前评估与 CI 门禁使用。

export type TestSummary = { pass: number; fail: number; total: number }
export type EvalGrade = "pass" | "warn" | "fail"

/** 解析 bun test 汇总行（如 " 42 pass\n 0 fail" / "Ran 42 tests across 3 files"）。 */
export function parseTestSummary(output: string): TestSummary | undefined {
  const pass = /(\d+)\s+pass/.exec(output)
  const fail = /(\d+)\s+fail/.exec(output)
  if (!pass && !fail) return undefined
  const p = pass ? Number(pass[1]) : 0
  const f = fail ? Number(fail[1]) : 0
  return { pass: p, fail: f, total: p + f }
}

/** 评分：0 失败且有用例 → pass；有失败但通过率 ≥80% → warn；否则 fail。 */
export function gradeEval(summary: TestSummary | undefined): { grade: EvalGrade; score: number } {
  if (!summary || summary.total === 0) return { grade: "fail", score: 0 }
  const score = summary.pass / summary.total
  if (summary.fail === 0) return { grade: "pass", score: 1 }
  if (score >= 0.8) return { grade: "warn", score }
  return { grade: "fail", score }
}

/** 人类可读报告行。 */
export function formatEvalReport(name: string, summary: TestSummary | undefined): string {
  const { grade, score } = gradeEval(summary)
  const pct = Math.round(score * 100)
  if (!summary) return `插件 ${name}：未发现可执行的测试（评分 0，等级 fail）`
  return `插件 ${name}：${summary.pass} 通过 / ${summary.fail} 失败（通过率 ${pct}%，等级 ${grade}）`
}
