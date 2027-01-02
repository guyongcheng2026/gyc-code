import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const SESSION_AUDIT_DIR = join(REPO, "security/session-audit")

function recordSessionEvent(sessionId: string, eventType: string, userId: string, details: any) {
  mkdirSync(SESSION_AUDIT_DIR, { recursive: true })
  const path = join(SESSION_AUDIT_DIR, sessionId + ".jsonl")
  const entry = {
    ts: new Date().toISOString(),
    sessionId,
    eventType,
    userId,
    ...details
  }
  writeFileSync(path, (existsSync(path) ? readFileSync(path, "utf8") : "") + JSON.stringify(entry) + "\n")
}

function listSessionEvents(sessionId: string): any[] {
  const path = join(SESSION_AUDIT_DIR, sessionId + ".jsonl")
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
}

function main() {
  mkdirSync(SESSION_AUDIT_DIR, { recursive: true })
  // 每次运行前清空旧会话，确保测试干净
  for (const f of require("node:fs").readdirSync(SESSION_AUDIT_DIR).filter(Boolean)) {
    require("node:fs").unlinkSync(join(SESSION_AUDIT_DIR, f))
  }
  // 自测：记录一条特权会话事件
  recordSessionEvent("sess-001", "会话创建", "admin", { source: "10.0.0.1" })
  recordSessionEvent("sess-001", "特权操作", "admin", { op: "资金转出", amount: 5000 })
  recordSessionEvent("sess-001", "会话结束", "admin", { reason: "正常退出" })

  const events = listSessionEvents("sess-001")
  console.log("[ok] session-audit: 会话 sess-001 事件数 " + events.length)
  for (const e of events) {
    console.log("  - " + e.ts + " " + e.eventType + " 用户=" + e.userId)
  }

  if (events.length !== 3) {
    console.error("[fail] 会话审计事件记录异常")
    process.exit(1)
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
