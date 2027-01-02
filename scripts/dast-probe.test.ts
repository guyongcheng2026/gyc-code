import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("dast-probe", () => {
  it("生成 DAST 扫描报告，High 漏洞时退出非 0", () => {
    let code = 0
    try {
      execSync("bun run scripts/dast-probe.mjs", { cwd: REPO, encoding: "utf8" })
    } catch (e) {
      code = e.status
    }
    const outPath = join(REPO, "security/dast-results.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.scannedDir).toBe("src/")
    expect(report.totalFindings).toBeGreaterThanOrEqual(0)
    expect(report.highFindings).toBeGreaterThanOrEqual(0)
    expect(Array.isArray(report.findings)).toBe(true)
    if (report.highFindings > 0) {
      expect(code).not.toBe(0)
    } else {
      expect(code).toBe(0)
    }
  })

  it("发现的每个漏洞包含必要字段", () => {
    execSync("bun run scripts/dast-probe.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/dast-results.json"), "utf8"))
    for (const f of report.findings) {
      expect(f.file).toBeDefined()
      expect(f.line).toBeGreaterThan(0)
      expect(f.code).toBeDefined()
      expect(f.pattern).toBeDefined()
      expect(["High", "Medium", "Low"]).toContain(f.severity)
    }
  })
})
