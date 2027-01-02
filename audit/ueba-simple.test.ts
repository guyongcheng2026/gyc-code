import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("ueba-simple", () => {
  it("生成 UEBA 异常检测报告，异常行为被识别", () => {
    // 预置高频操作日志（触发异常）
    const auditLog = join(REPO, "security/audit.log.jsonl")
    const lines = []
    for (let i = 0; i < 60; i++) {
      lines.push(JSON.stringify({ type: "文件读取", user: "attacker", ts: new Date().toISOString() }))
    }
    lines.push(JSON.stringify({ type: "正常登录", user: "normal", ts: new Date().toISOString() }))
    writeFileSync(auditLog, lines.join("\n") + "\n")

    execSync("bun run audit/ueba-simple.mjs", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/ueba-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.totalLines).toBe(61)
    expect(report.totalUsers).toBe(2)
    expect(report.anomalyCount).toBeGreaterThan(0)
    const highAnomaly = report.anomalies.find((a) => a.user === "attacker" && a.severity === "High")
    expect(highAnomaly).toBeDefined()
    expect(highAnomaly.type).toBe("操作频率异常")
  })

  it("正常用户不应产生高危异常", () => {
    execSync("bun run audit/ueba-simple.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/ueba-result.json"), "utf8"))
    const normalAnomalies = report.anomalies.filter((a) => a.user === "normal")
    expect(normalAnomalies.length).toBe(0)
  })
})
