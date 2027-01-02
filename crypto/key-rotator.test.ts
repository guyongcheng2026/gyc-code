import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("key-rotator", () => {
  it("生成数据密钥并标记过期时间", () => {
    execSync("bun run crypto/key-rotator.mjs", { cwd: REPO, encoding: "utf8" })
    const reportPath = join(REPO, "security/kms-local/rotation-report.json")
    expect(existsSync(reportPath)).toBe(true)
    const report = JSON.parse(readFileSync(reportPath, "utf8"))
    expect(report.rotated).toBe(true)
    expect(report.newKeyId).toBeDefined()
    expect(report.newKeyId.length).toBeGreaterThan(0)
  })

  it("短期内重复运行不重复轮换，使用现有密钥", () => {
    execSync("bun run crypto/key-rotator.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/kms-local/rotation-report.json"), "utf8"))
    expect(report.rotated).toBe(false)
    expect(report.currentKeyId).toBeDefined()
    expect(report.daysRemaining).toBeGreaterThan(0)
  })
})
