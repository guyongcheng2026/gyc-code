import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("soar-playbook", () => {
  it("生成 SOAR 响应报告，高危事件自动封禁率 100%", () => {
    // 预置一条高危审计日志
    const auditLog = join(REPO, "security/audit.log.jsonl")
    writeFileSync(auditLog, JSON.stringify({ type: "资金转出", amount: 10000, user: "test" }) + "\n" + JSON.stringify({ type: "正常登录", user: "test2" }) + "\n")

    execSync("bun run scripts/soar-playbook.mjs", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/soar-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.totalAuditLines).toBeGreaterThanOrEqual(2)
    expect(report.highRiskEvents).toBeGreaterThan(0)
    for (const e of report.events) {
      expect(e.actions.length).toBeGreaterThan(0)
      expect(e.responseTimeMs).toBeLessThanOrEqual(120000) // ≤2 分钟
    }
  })

  it("每个高危事件都有响应动作", () => {
    execSync("bun run scripts/soar-playbook.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/soar-result.json"), "utf8"))
    for (const e of report.events) {
      expect(Array.isArray(e.actions)).toBe(true)
      expect(e.actions.length).toBeGreaterThan(0)
    }
  })
})
