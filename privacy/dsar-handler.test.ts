import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("dsar-handler", () => {
  it("生成 DSAR 处置报告，定位用户个人数据", () => {
    // 预置一条包含 testUser001 的审计日志
    const auditDir = join(REPO, "security")
    mkdirSync(auditDir, { recursive: true })
    writeFileSync(join(auditDir, "dsar-test.jsonl"), JSON.stringify({ user: "testUser001", action: "登录", phone: "13812345678", ts: new Date().toISOString() }) + "\n")

    execSync("bun run privacy/dsar-handler.mjs", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/dsar-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.requestType).toBe("access")
    expect(report.targetUserId).toBe("testUser001")
    expect(report.totalFindings).toBeGreaterThan(0)
    expect(report.deadline).toBeDefined()
    expect(Array.isArray(report.findings)).toBe(true)
  })

  it("处置报告包含30天截止期限", () => {
    execSync("bun run privacy/dsar-handler.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/dsar-result.json"), "utf8"))
    const deadline = new Date(report.deadline)
    const now = new Date()
    const diffDays = (deadline.getTime() - now.getTime()) / (24 * 3600 * 1000)
    expect(diffDays).toBeGreaterThan(20)
    expect(diffDays).toBeLessThan(40)
  })
})
