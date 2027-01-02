import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("dlp-file-monitor", () => {
  it("生成 DLP 报告，敏感文件外传被拦截", () => {
    execSync("bun run dlp/file-monitor.mjs", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/dlp-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.scannedOperations).toBe(5)
    expect(report.blockedCount).toBe(2)
    expect(Array.isArray(report.blocked)).toBe(true)
    for (const b of report.blocked) {
      expect(b.action).toBe("blocked")
      expect(b.reason).toBeDefined()
    }
  })

  it("正常内部通道不被拦截", () => {
    execSync("bun run dlp/file-monitor.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/dlp-result.json"), "utf8"))
    const internalOps = report.blocked.filter((b: any) => b.channel === "internal-api" || b.channel === "internal-file-share")
    expect(internalOps.length).toBe(0)
  })
})
