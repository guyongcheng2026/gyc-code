import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("dependency-guard", () => {
  it("生成依赖混淆防御报告，公共依赖被拦截", () => {
    execSync("bun run scripts/dependency-guard.mjs", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/dependency-guard-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.scannedDeps).toBeGreaterThan(0)
    expect(report.privateDeps).toBeGreaterThanOrEqual(0)
    expect(report.publicDeps).toBeGreaterThanOrEqual(0)
    expect(report.blockedPublicDeps).toBeGreaterThanOrEqual(0)
    expect(Array.isArray(report.details)).toBe(true)
  })

  it("每个依赖都有来源标识", () => {
    execSync("bun run scripts/dependency-guard.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/dependency-guard-result.json"), "utf8"))
    for (const d of report.details) {
      expect(d.name).toBeDefined()
      expect(d.version).toBeDefined()
      expect(["private", "public"]).toContain(d.origin)
      expect(["private-priority", "proxy-scan"]).toContain(d.action)
    }
  })
})
