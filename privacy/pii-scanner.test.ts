import { describe, expect, it, beforeAll, afterAll } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const TMP_DIR = join(REPO, "security/pii-test-fixture")

beforeAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true })
  mkdirSync(TMP_DIR, { recursive: true })
  writeFileSync(join(TMP_DIR, "fixture.ts"), "const ssn = '123-45-6789'\nconst phone = '13812345678'\nconst normal = 'hello world'\n")
})

afterAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true })
})

describe("pii-scanner", () => {
  it("生成 PII 扫描报告，字段完整", () => {
    execSync("bun run privacy/pii-scanner.mjs", {
      cwd: REPO,
      encoding: "utf8",
      env: { ...process.env, PII_SCAN_DIR: TMP_DIR }
    })
    const outPath = join(REPO, "security/pii-scan-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.scannedDir).toBe(TMP_DIR)
    expect(report.totalFindings).toBeGreaterThanOrEqual(2)
    expect(report.byType.SSN).toBeGreaterThanOrEqual(1)
    expect(report.byType.手机号).toBeGreaterThanOrEqual(1)
    expect(Array.isArray(report.findings)).toBe(true)
  })

  it("发现的 PII 包含必要字段且值已脱敏", () => {
    execSync("bun run privacy/pii-scanner.mjs", {
      cwd: REPO,
      encoding: "utf8",
      env: { ...process.env, PII_SCAN_DIR: TMP_DIR }
    })
    const report = JSON.parse(readFileSync(join(REPO, "security/pii-scan-result.json"), "utf8"))
    for (const f of report.findings) {
      expect(f.file).toBeDefined()
      expect(f.line).toBeGreaterThan(0)
      expect(f.type).toBeDefined()
      expect(f.value).toMatch(/\*/)
    }
  })
})
