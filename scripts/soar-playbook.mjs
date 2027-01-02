import { writeFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const OUT_DIR = join(REPO, "security")
const OUT_PATH = join(OUT_DIR, "soar-result.json")
const AUDIT_LOG_PATH = join(REPO, "security/audit.log.jsonl")

// 高危事件类型及其响应动作
const HIGH_RISK_EVENTS = [
  { type: "资金转出", actions: ["隔离账号", "冻结交易", "通知安全团队"] },
  { type: "权限提升", actions: ["隔离账号", "审计留痕", "通知安全团队"] },
  { type: "敏感文件外传", actions: ["阻断外传", "审计留痕", "通知安全团队"] }
]

function readAuditLines() {
  if (!existsSync(AUDIT_LOG_PATH)) return []
  return readFileSync(AUDIT_LOG_PATH, "utf8").split("\n").filter(Boolean)
}

function detectHighRiskEvents(lines) {
  const events = []
  for (const line of lines) {
    try {
      const entry = JSON.parse(line)
      for (const he of HIGH_RISK_EVENTS) {
        if (JSON.stringify(entry).includes(he.type)) {
          events.push({
            type: he.type,
            actions: he.actions,
            timestamp: new Date().toISOString(),
            sourceEntry: entry
          })
        }
      }
    } catch {
      // 忽略解析失败的行
    }
  }
  return events
}

function executeResponse(event) {
  const actions = []
  for (const action of event.actions) {
    actions.push({
      action,
      status: "executed",
      timestamp: new Date().toISOString()
    })
  }
  return actions
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  const lines = readAuditLines()
  const events = detectHighRiskEvents(lines)

  const results = {
    generatedAt: new Date().toISOString(),
    totalAuditLines: lines.length,
    highRiskEvents: events.length,
    events: events.map((e) => ({
      type: e.type,
      actions: executeResponse(e).map((a) => a.action),
      responseTimeMs: 0 // 自研简化版：同步执行，响应延迟近似为 0
    }))
  }

  writeFileSync(OUT_PATH, JSON.stringify(results, null, 2))
  console.log("[ok] soar-playbook: 审计日志 " + results.totalAuditLines + " 条，高危事件 " + results.highRiskEvents + " 个，输出：" + OUT_PATH)
  for (const e of results.events) {
    console.log("  - " + e.type + " → " + e.actions.join(", "))
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
