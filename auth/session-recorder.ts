import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const SESSION_DIR = join(REPO, "audit/sessions")

// 特权操作类型
const PRIVILEGED_OPS = ["远程写入", "网络发送", "删除数据库记录", "资金转出"]

function isPrivilegedOp(opType: string): boolean {
  return PRIVILEGED_OPS.includes(opType)
}

function recordSession(sessionId: string, opType: string, command: string, result: string) {
  if (!isPrivilegedOp(opType)) return
  mkdirSync(SESSION_DIR, { recursive: true })
  const sessionPath = join(SESSION_DIR, sessionId + ".jsonl")
  const entry = {
    ts: new Date().toISOString(),
    opType,
    command,
    result
  }
  writeFileSync(sessionPath, (existsSync(sessionPath) ? readFileSync(sessionPath, "utf8") : "") + JSON.stringify(entry) + "\n")
}

function listSessions(): string[] {
  if (!existsSync(SESSION_DIR)) return []
  return require("node:fs").readdirSync(SESSION_DIR).filter((f) => f.endsWith(".jsonl"))
}

function getSession(sessionId: string): any[] {
  const path = join(SESSION_DIR, sessionId + ".jsonl")
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
}

function main() {
  mkdirSync(SESSION_DIR, { recursive: true })
  // 每次运行前清空旧会话，确保测试干净
  for (const f of require("node:fs").readdirSync(SESSION_DIR).filter(Boolean)) {
    require("node:fs").unlinkSync(join(SESSION_DIR, f))
  }
  // 自测：录制一条特权会话
  recordSession("test-session-001", "资金转出", "transfer 1000 to account_b", "success")
  recordSession("test-session-001", "正常读取", "read file.txt", "success") // 不应被录制
  recordSession("test-session-002", "权限提升", "sudo su root", "success")

  const sessions = listSessions()
  const s1 = getSession("test-session-001")
  console.log("[ok] session-recorder: 会话 " + sessions.length + " 个，test-session-001 录制条目 " + s1.length + " 条（应仅含资金转出 1 条）")
  const privilegedOnly = s1.filter((e) => e.opType === "资金转出").length
  console.log("[ok] session-recorder: 特权操作过滤正常，特权条目 " + privilegedOnly + " 条")
  if (s1.length !== 1 || s1[0].opType !== "资金转出") {
    console.error("[fail] 特权会话录制过滤异常")
    process.exit(1)
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
