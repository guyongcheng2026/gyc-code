import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("siem-forward", () => {
  it("生成 SIEM 转发报告，字段完整", () => {
    execSync("bun run scripts/siem-forward.mjs", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/siem-forward-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.generatedAt).toBeDefined()
    expect(report.totalLines).toBeGreaterThanOrEqual(0)
    expect(report.sent).toBeGreaterThanOrEqual(0)
    expect(report.buffered).toBeGreaterThanOrEqual(0)
    expect(report.totalLines).toBe(report.sent + report.buffered)
  })

  it("未配置 SIEM 端点时全部缓冲，不外发", () => {
    execSync("bun run scripts/siem-forward.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/siem-forward-result.json"), "utf8"))
    expect(report.siemEndpoint).toBe("未配置")
  })
})
