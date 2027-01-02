import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const AUDIT_LOG_PATH = join(REPO, "security/audit.log.jsonl")
const OUT_DIR = join(REPO, "security")
const OUT_PATH = join(OUT_DIR, "itdr-result.json")
const LOCK_DIR = join(REPO, "security/locked-accounts")

function isSuspiciousLocation(location) {
  return ["海外", "未知"].includes(location)
}

function isOffHours(hour) {
  return hour < 9 || hour > 18
}

function isPrivilegeEscalation(action) {
  return ["权限提升", "系统配置变更", "用户权限变更"].includes(action)
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  mkdirSync(LOCK_DIR, { recursive: true })

  let lines = []
  if (existsSync(AUDIT_LOG_PATH)) {
    lines = readFileSync(AUDIT_LOG_PATH, "utf8").split("\n").filter(Boolean)
  }

  const alerts = []
  const locked = []

  for (const line of lines) {
    try {
      const entry = JSON.parse(line)
      const user = entry.user || "unknown"
      const hour = new Date(entry.ts || Date.now()).getHours()

      if (isSuspiciousLocation(entry.location || "")) {
        alerts.push({ user, type: "异常登录地点", location: entry.location, severity: "High" })
        locked.push(user)
      }
      if (isOffHours(hour) && entry.action && isPrivilegeEscalation(entry.action)) {
        alerts.push({ user, type: "非工作时间权限提升", action: entry.action, severity: "High" })
        locked.push(user)
      }
    } catch {
      // 忽略解析失败
    }
  }

  const uniqueLocked = [...new Set(locked)]
  for (const u of uniqueLocked) {
    writeFileSync(join(LOCK_DIR, u + ".lock"), JSON.stringify({ lockedAt: new Date().toISOString(), reason: "ITDR 自动锁定" }, null, 2))
  }

  const result = {
    generatedAt: new Date().toISOString(),
    totalLines: lines.length,
    alertCount: alerts.length,
    lockedCount: uniqueLocked.length,
    alerts: alerts,
    lockedAccounts: uniqueLocked
  }

  writeFileSync(OUT_PATH, JSON.stringify(result, null, 2))
  console.log("[ok] itdr-monitor: 审计日志 " + lines.length + " 条，告警 " + alerts.length + " 个，锁定账号 " + uniqueLocked.length + " 个，输出：" + OUT_PATH)
  for (const a of alerts) {
    console.log("  - " + a.user + " " + a.type + " (" + a.severity + ")")
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
