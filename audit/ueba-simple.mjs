import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const AUDIT_LOG_PATH = join(REPO, "security/audit.log.jsonl")
const OUT_DIR = join(REPO, "security")
const OUT_PATH = join(OUT_DIR, "ueba-result.json")

// 简单行为基线：用户 -> { 操作计数, 操作类型集合, 小时分布 }
const baselines = new Map()

function loadAuditLines() {
  if (!existsSync(AUDIT_LOG_PATH)) return []
  return readFileSync(AUDIT_LOG_PATH, "utf8").split("\n").filter(Boolean)
}

function buildBaseline(lines) {
  const userStats = new Map()
  for (const line of lines) {
    try {
      const entry = JSON.parse(line)
      const user = entry.user || "unknown"
      const op = entry.opType || entry.type || "unknown"
      const hour = new Date(entry.ts || Date.now()).getHours()

      if (!userStats.has(user)) {
        userStats.set(user, { opCount: 0, ops: new Set(), hours: new Set() })
      }
      const s = userStats.get(user)
      s.opCount++
      s.ops.add(op)
      s.hours.add(hour)
    } catch {
      // 忽略解析失败
    }
  }
  return userStats
}

function detectAnomalies(userStats) {
  const anomalies = []
  for (const [user, stats] of userStats) {
    // 异常：单会话操作数异常高（>50）
    if (stats.opCount > 50) {
      anomalies.push({
        user,
        type: "操作频率异常",
        detail: "单会话操作数 " + stats.opCount + "，阈值 50",
        severity: "High"
      })
    }
    // 异常：跨小时段操作（跨越多个小时）
    if (stats.hours.size > 8) {
      anomalies.push({
        user,
        type: "跨时段操作异常",
        detail: "涉及 " + stats.hours.size + " 个不同小时",
        severity: "Medium"
      })
    }
  }
  return anomalies
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  const lines = loadAuditLines()
  const userStats = buildBaseline(lines)
  const anomalies = detectAnomalies(userStats)

  const report = {
    generatedAt: new Date().toISOString(),
    totalLines: lines.length,
    totalUsers: userStats.size,
    anomalyCount: anomalies.length,
    anomalies: anomalies
  }

  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2))
  console.log("[ok] ueba-simple: 审计日志 " + lines.length + " 条，用户 " + userStats.size + " 个，异常 " + anomalies.length + " 个，输出：" + OUT_PATH)
  for (const a of anomalies) {
    console.log("  - " + a.user + " " + a.type + " (" + a.severity + "): " + a.detail)
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
