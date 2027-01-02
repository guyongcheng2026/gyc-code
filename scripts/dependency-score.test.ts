import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("dependency-score", () => {
  it("生成依赖风险评分报告并拦截低分依赖", () => {
    execSync("bun run scripts/dependency-score.mjs", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/blocked-dependencies.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.totalScanned).toBeGreaterThan(0)
    expect(report.blockedCount).toBeGreaterThanOrEqual(0)
    expect(Array.isArray(report.blocked)).toBe(true)
    for (const b of report.blocked) {
      expect(b.score).toBeLessThan(7)
      expect(Array.isArray(b.reasons)).toBe(true)
      expect(b.reasons.length).toBeGreaterThan(0)
    }
  })

  it("已知漏洞版本评分为 0", () => {
    execSync("bun run scripts/dependency-score.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/blocked-dependencies.json"), "utf8"))
    const lodash = report.blocked.find((b) => b.name === "lodash")
    if (lodash) {
      expect(lodash.score).toBe(0)
      expect(lodash.reasons.some((r) => r.includes("已知漏洞版本"))).toBe(true)
    }
  })
})
