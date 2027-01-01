// 安全审计日志（等保 3.0 · 审计留痕，不可篡改）
//
// 所有文件读取/修改、命令执行、远程操作均写入 append-only JSONL 审计日志：
//   - 只追加，不整条删除/篡改
//   - 保留不少于 6 个月（由运维策略控制轮转，本模块仅负责落盘）
//   - 每条记录包含 hash 与 prev_hash，形成哈希链，防止篡改
//   - 记录操作类型、目标、结果、会话、角色、时间戳、地点、前后值，便于事后溯源
//
// 日志路径：<stateDir>/audit/audit.log  （stateDir = %LOCALAPPDATA%\gyccode 等）
import { appendFileSync, mkdirSync, existsSync, readFileSync, writeFileSync } from "fs"
import { join } from "path"
import { createHash } from "crypto"
import { Path } from "../global"

const AUDIT_DIR = join(Path.state, "audit")
const AUDIT_LOG = join(AUDIT_DIR, "audit.log")

function ensureAuditDir(): void {
  if (!existsSync(AUDIT_DIR)) mkdirSync(AUDIT_DIR, { recursive: true })
}

export interface AuditRecord {
  /** ISO 8601 时间戳（省略时由 recordAudit 自动填充） */
  readonly ts?: string
  /** 会话 ID（可选） */
  readonly sessionID?: string
  /** 操作类型：shell/write/read/edit/webfetch/apply_patch/... */
  readonly operation: string
  /** 操作目标：命令字符串、文件路径、URL 等 */
  readonly target: string
  /** 结果：allow / deny */
  readonly result: "allow" | "deny"
  /** 当前用户角色（四岗分离，可选） */
  readonly role?: string
  /** 操作地点（可选） */
  readonly location?: string
  /** 变更前值（可选，脱敏后） */
  readonly beforeValue?: string
  /** 变更后值（可选，脱敏后） */
  readonly afterValue?: string
  /** diff 摘要：审批类操作（rsi-refactor-approval / rsi-vuln-fix 等）必填——
   *  审批人必须阅读 diff 摘要才能批准，防止形式化签字（GYC-RSI-2026-002 §3.3） */
  readonly diffSummary?: string
  /** 额外细节（脱敏后） */
  readonly detail?: string
}

/** 读取最后一条审计记录的 hash，用于构建哈希链。 */
function readLastHash(): string {
  try {
    if (!existsSync(AUDIT_LOG)) return ""
    const text = readFileSync(AUDIT_LOG, "utf8")
    const lines = text.trim().split("\n").filter(Boolean)
    if (lines.length === 0) return ""
    const last = JSON.parse(lines[lines.length - 1] ?? "")
    return last.hash ?? ""
  } catch {
    return ""
  }
}

/** 递归按键排序的确定性 JSON 序列化（忽略 undefined 字段，与 JSON.stringify 一致）。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`
}

/**
 * 计算记录的哈希（包含 ts 与 prev_hash，形成不可篡改链）。
 * 必须排除 hash 字段本身，且计算与落盘使用同一份 ts——旧实现先算 hash
 * 再补 ts，且 verify 时把 hash 自身也拼进 payload，导致链永远校验失败。
 */
function computeHash(record: Record<string, unknown>): string {
  const { hash: _hash, ...payload } = record
  return createHash("sha256").update(stableStringify(payload)).digest("hex")
}

/** 追加一条审计记录。失败时只记警告，绝不阻断业务流程。 */
export function recordAudit(input: AuditRecord): void {
  try {
    ensureAuditDir()
    const prevHash = readLastHash()
    const recordWithPrev: Record<string, unknown> = {
      ...input,
      ts: input.ts ?? new Date().toISOString(),
      prev_hash: prevHash,
    }
    const hash = computeHash(recordWithPrev)
    const line = JSON.stringify({
      ...recordWithPrev,
      hash,
    })
    appendFileSync(AUDIT_LOG, line + "\n", { encoding: "utf8" })
  } catch {
    // 审计落盘失败不得阻断业务（等保要求审计不应成为单点故障）
  }
}

/** 验证审计日志哈希链的完整性。返回 true 表示链完整，false 表示被篡改。 */
export function verifyAuditChain(): boolean {
  try {
    if (!existsSync(AUDIT_LOG)) return true
    const text = readFileSync(AUDIT_LOG, "utf8")
    const lines = text.trim().split("\n").filter(Boolean)
    let prevHash = ""
    for (const line of lines) {
      const record = JSON.parse(line) as Record<string, unknown>
      if (record.prev_hash !== prevHash) return false
      const expectedHash = computeHash(record)
      if (record.hash !== expectedHash) return false
      prevHash = record.hash as string
    }
    return true
  } catch {
    return false
  }
}

/** 7.5-P1：审计日志轮转策略。
 * 普通审计日志保留 ≥ 6 个月（180 天）；敏感操作（shell/write/delete/webfetch）保留 ≥ 1 年（365 天）。
 * 返回被移除的记录数。失败时返回 -1。 */
export function rotateAuditLog(): number {
  try {
    if (!existsSync(AUDIT_LOG)) return 0
    const text = readFileSync(AUDIT_LOG, "utf8")
    const lines = text.trim().split("\n").filter(Boolean)
    if (lines.length === 0) return 0

    const now = Date.now()
    const MS_6MONTHS = 180 * 24 * 60 * 60 * 1000
    const MS_1YEAR = 365 * 24 * 60 * 60 * 1000

    const SENSITIVE_OPS = new Set(["shell", "write", "edit", "apply_patch", "webfetch", "delete"])

    const kept: string[] = []
    let removed = 0
    for (const line of lines) {
      const record = JSON.parse(line)
      const ts = new Date(record.ts).getTime()
      const age = now - ts
      const isSensitive = SENSITIVE_OPS.has(record.operation)
      const maxAge = isSensitive ? MS_1YEAR : MS_6MONTHS
      if (age <= maxAge) {
        kept.push(line)
      } else {
        removed++
      }
    }

    // 重写日志文件（只保留未过期记录）。删除前缀会破坏原哈希链（首条 kept
    // 的 prev_hash 指向已删除记录），因此按保留内容重算链，保证轮转后仍可校验。
    ensureAuditDir()
    let prevHash = ""
    const rewritten: string[] = []
    for (const line of kept) {
      const record = JSON.parse(line) as Record<string, unknown>
      const next: Record<string, unknown> = { ...record, prev_hash: prevHash }
      const hash = computeHash(next)
      next.hash = hash
      prevHash = hash
      rewritten.push(JSON.stringify(next))
    }
    writeFileSync(AUDIT_LOG, rewritten.join("\n") + (rewritten.length > 0 ? "\n" : ""), { encoding: "utf8" })
    return removed
  } catch {
    return -1
  }
}
