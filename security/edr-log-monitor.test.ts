import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("edr-log-monitor", () => {
  it("生成 EDR 监控报告，威胁事件被检测", () => {
    execSync("bun run security/edr-log-monitor.mjs", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/edr-monitor-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.totalEvents).toBeGreaterThan(0)
    expect(report.threatCount).toBeGreaterThan(0)
    expect(Array.isArray(report.threats)).toBe(true)
    for (const t of report.threats) {
      expect(t.timestamp).toBeDefined()
      expect(t.type).toBeDefined()
      expect(t.detail).toBeDefined()
    }
  })

  it("威胁类型覆盖进程、网络、文件", () => {
    execSync("bun run security/edr-log-monitor.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/edr-monitor-result.json"), "utf8"))
    const types = report.threats.map((t) => t.type)
    expect(types.some((t) => t.includes("进程"))).toBe(true)
    expect(types.some((t) => t.includes("网络"))).toBe(true)
    expect(types.some((t) => t.includes("加密"))).toBe(true)
  })
})
