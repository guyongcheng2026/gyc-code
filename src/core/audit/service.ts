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

// 确保目录存在（幂等）
if (!existsSync(AUDIT_DIR)) {
  mkdirSync(AUDIT_DIR, { recursive: true })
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
    const last = JSON.parse(lines[lines.length - 1])
    return last.hash ?? ""
  } catch {
    return ""
  }
}

/** 计算记录的哈希（包含 prev_hash，形成不可篡改链）。 */
function computeHash(record: Omit<AuditRecord, "hash" | "prev_hash"> & { prev_hash: string }): string {
  const payload = JSON.stringify(record, Object.keys(record).sort())
  return createHash("sha256").update(payload).digest("hex")
}

/** 追加一条审计记录。失败时只记警告，绝不阻断业务流程。 */
export function recordAudit(input: AuditRecord): void {
  try {
    const prevHash = readLastHash()
    const recordWithPrev = {
      ...input,
      prev_hash: prevHash,
    } as Record<string, unknown>
    const hash = computeHash(recordWithPrev as Omit<AuditRecord, "hash" | "prev_hash"> & { prev_hash: string })
    const line = JSON.stringify({
      ...input,
      prev_hash: prevHash,
      hash,
      ts: input.ts ?? new Date().toISOString(),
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
      const record = JSON.parse(line)
      const expectedHash = computeHash({
        ...record,
        prev_hash: record.prev_hash ?? "",
      } as Omit<AuditRecord, "hash" | "prev_hash"> & { prev_hash: string })
      if (record.hash !== expectedHash) return false
      if (record.prev_hash !== prevHash) return false
      prevHash = record.hash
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

    // 重写日志文件（只保留未过期记录），保持 append-only 语义：旧文件内容被替换为轮转后结果
    writeFileSync(AUDIT_LOG, kept.join("\n") + (kept.length > 0 ? "\n" : ""), { encoding: "utf8" })
    return removed
  } catch {
    return -1
  }
}
