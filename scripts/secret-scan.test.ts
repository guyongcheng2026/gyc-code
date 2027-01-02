import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("secret-scan", () => {
  it("生成秘密扫描报告，发现硬编码秘密时拦截", () => {
    let code = 0
    try {
      execSync("bun run scripts/secret-scan.mjs", { cwd: REPO, encoding: "utf8" })
    } catch (e) {
      code = e.status
    }
    const outPath = join(REPO, "security/secret-scan-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.scannedDir).toBe("src/")
    expect(report.totalFindings).toBeGreaterThanOrEqual(0)
    expect(report.byType).toBeDefined()
    expect(Array.isArray(report.findings)).toBe(true)
    if (report.totalFindings > 0) {
      expect(code).not.toBe(0)
    } else {
      expect(code).toBe(0)
    }
  })

  it("发现的秘密包含必要字段且值已脱敏", () => {
    let code = 0
    try {
      execSync("bun run scripts/secret-scan.mjs", { cwd: REPO, encoding: "utf8" })
    } catch (e) {
      code = e.status
    }
    const report = JSON.parse(readFileSync(join(REPO, "security/secret-scan-result.json"), "utf8"))
    for (const f of report.findings) {
      expect(f.file).toBeDefined()
      expect(f.line).toBeGreaterThan(0)
      expect(f.type).toBeDefined()
      expect(f.value).toMatch(/\*/)
    }
  })
})
