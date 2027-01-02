import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("itdr-monitor", () => {
  it("ITDR 监控：异常登录地点和非工作时间权限提升被检测并锁定账号", () => {
    const auditLog = join(REPO, "security/audit.log.jsonl")
    writeFileSync(auditLog, JSON.stringify({ user: "attacker", type: "登录", location: "海外", ts: new Date().toISOString() }) + "\n" + JSON.stringify({ user: "attacker", type: "权限提升", action: "系统配置变更", ts: new Date().toISOString(), hour: 23 }) + "\n" + JSON.stringify({ user: "normal", type: "登录", location: "上海", ts: new Date().toISOString() }) + "\n")

    execSync("bun run auth/itdr-monitor.mjs", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/itdr-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.totalLines).toBe(3)
    expect(report.alertCount).toBeGreaterThan(0)
    expect(report.lockedCount).toBeGreaterThan(0)
    const attackerAlert = report.alerts.find((a: any) => a.user === "attacker")
    expect(attackerAlert).toBeDefined()
    expect(report.lockedAccounts).toContain("attacker")
    expect(report.lockedAccounts).not.toContain("normal")
  })

  it("锁定账号文件已生成", () => {
    execSync("bun run auth/itdr-monitor.mjs", { cwd: REPO, encoding: "utf8" })
    const lockDir = join(REPO, "security/locked-accounts")
    expect(existsSync(lockDir)).toBe(true)
    const files = existsSync(lockDir) ? require("node:fs").readdirSync(lockDir).filter(Boolean) : []
    expect(files.length).toBeGreaterThan(0)
  })
})
