import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("iast-sensor", () => {
  it("IAST 传感器自测通过，污点检测正常工作", () => {
    execSync("bun run scripts/iast-sensor.mjs", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/iast-results.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.taintDetectionWorks).toBe(true)
    expect(Array.isArray(report.sensitiveSinks)).toBe(true)
    expect(report.sensitiveSinks.length).toBeGreaterThan(0)
    expect(report.generatedAt).toBeDefined()
  })

  it("敏感 sink 列表包含核心危险函数", () => {
    execSync("bun run scripts/iast-sensor.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/iast-results.json"), "utf8"))
    expect(report.sensitiveSinks).toContain("child_process.spawn")
    expect(report.sensitiveSinks).toContain("db.run")
    expect(report.sensitiveSinks).toContain("eval")
  })
})
