import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("abac-engine", () => {
  it("ABAC 引擎：财务部门工作时间允许，非工作时间拒绝，非合规设备拒绝", () => {
    execSync("bun run auth/abac-engine.ts", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/abac-eval-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.policyRules).toBeGreaterThan(0)
    const r1 = report.testResults.find((t: any) => t.scenario === "财务部门工作时间资金转出")
    const r2 = report.testResults.find((t: any) => t.scenario === "非工作时间资金转出")
    const r3 = report.testResults.find((t: any) => t.scenario === "非合规设备操作")
    expect(r1.allowed).toBe(true)
    expect(r2.allowed).toBe(false)
    expect(r3.allowed).toBe(false)
  })

  it("策略规则非空", () => {
    execSync("bun run auth/abac-engine.ts", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/abac-eval-result.json"), "utf8"))
    expect(report.policyRules).toBeGreaterThan(0)
  })
})
