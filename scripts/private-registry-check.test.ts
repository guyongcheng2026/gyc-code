import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("private-registry-check", () => {
  it("生成私有仓库检查报告，公共仓库直连被阻断", () => {
    let code = 0
    try {
      execSync("bun run scripts/private-registry-check.mjs", { cwd: REPO, encoding: "utf8" })
    } catch (e) {
      code = e.status
    }
    const outPath = join(REPO, "security/registry-check-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.scannedDeps).toBeGreaterThan(0)
    expect(report.privateDeps).toBeGreaterThanOrEqual(0)
    expect(report.publicDeps).toBeGreaterThanOrEqual(0)
    expect(Array.isArray(report.details)).toBe(true)
    for (const d of report.details) {
      expect(d.name).toBeDefined()
      expect(d.version).toBeDefined()
      expect(["private-registry", "public-registry"]).toContain(d.source)
      expect(["cached", "direct-connection-blocked"]).toContain(d.status)
    }
    if (report.publicDeps > 0) {
      expect(code).not.toBe(0)
    } else {
      expect(code).toBe(0)
    }
  })

  it("每个依赖都有来源标识", () => {
    let code = 0
    try {
      execSync("bun run scripts/private-registry-check.mjs", { cwd: REPO, encoding: "utf8" })
    } catch (e) {
      code = e.status
    }
    const report = JSON.parse(readFileSync(join(REPO, "security/registry-check-result.json"), "utf8"))
    for (const d of report.details) {
      expect(d.name).toBeDefined()
      expect(d.version).toBeDefined()
      expect(["private-registry", "public-registry"]).toContain(d.source)
      expect(["cached", "direct-connection-blocked"]).toContain(d.status)
    }
  })
})
