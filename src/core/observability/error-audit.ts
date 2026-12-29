/**
 * logError 的结构化落库旁路。
 *
 * 控制台输出不持久、也不带会话维度：进程一关就没法回答「昨晚那批失败到底是哪些
 * scope」。这里提供一份可注入的写入函数，把 scope / message / session / fields
 * 追加进 error_audit 表。
 *
 * 三条硬约束（都是为了不让「记录错误」本身变成新的故障源）：
 * 1. 数据库不可用时静默跳过——错误日志是兜底路径，不能反过来把调用方拖挂。
 * 2. 写入失败降级为 debug 日志，绝不抛。
 * 3. 非法 fields（比如循环引用）不能让整个 logError 调用炸掉。
 */

import { createHash, randomUUID } from "node:crypto"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "../database/database"
import { ErrorAuditTable } from "../session/sql"
import type { SessionSchema } from "../session/schema"

/** 链首哨兵：第一条记录的 prev_hash。 */
export const AUDIT_CHAIN_SEED = ""

/**
 * 等保 8.1.4.3 d：计算单条审计记录的链式摘要。
 * 摘要覆盖「上一条摘要 + 本条全部可判定字段」，任何历史行被改写都会使后续链断裂。
 */
export function auditEntryHash(input: {
  prevHash: string
  id: string
  scope: string
  message: string
  level: string
  timeCreated: number
}): string {
  return createHash("sha256")
    .update(
      [input.prevHash, input.id, input.scope, input.message, input.level, String(input.timeCreated)].join("\u0000"),
    )
    .digest("hex")
}

// 同一 scope+level+message 在窗口期内只落库一次，避免连续报错（如
//  provider 60s 头超时重试）把 error_audit 表写满。窗口期过后条目自动过期。
const DEDUPE_WINDOW_MS = 60_000
const MAX_DEDUPE_ENTRIES = 1000
const dedupeMap = new Map<string, number>()

// 等保 8.1.4.3 c/d：审计记录留存不少于 6 个月。留存期内禁止删除；
// 超过留存期仅允许「先归档导出、再清理」，用于防止审计库无限增长。
export const AUDIT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000

/** 审计留存截止时间：早于该时间的记录才允许进入归档清理流程。 */
export function auditRetentionCutoff(now = Date.now()): number {
  return now - AUDIT_RETENTION_MS
}

function dedupeKey(record: ErrorAuditRecord): string {
  return `${record.scope}\u0000${record.level ?? "error"}\u0000${record.message}`
}

function pruneDedupe(now: number): void {
  if (dedupeMap.size <= MAX_DEDUPE_ENTRIES) return
  for (const [k, v] of dedupeMap) {
    if (now - v > DEDUPE_WINDOW_MS) dedupeMap.delete(k)
  }
}

/** fields 落库 JSON 字符数上限：超过只保留预览，防止单条大 payload 撑爆审计库。 */
export const MAX_FIELDS_JSON_CHARS = 16 * 1024
const FIELDS_PREVIEW_CHARS = 4 * 1024

export interface ErrorAuditRecord {
  scope: string
  message: string
  /** 可空：进程级错误（CLI 启动、配置加载）没有会话。 */
  sessionID?: SessionSchema.ID | undefined
  /** 错误级别 */
  level?: "error" | "warn" | "info" | "debug" | undefined
  fields?: Record<string, unknown> | undefined
}

/**
 * fields 序列化成 JSON 列。循环引用 / BigInt 这类不能 JSON.stringify 的值会被
 * 整体替换为占位说明——宁可丢字段，也不要因为一条日志的附加信息抛异常。
 */
function encodeFields(fields: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!fields || Object.keys(fields).length === 0) return undefined
  try {
    const json = JSON.stringify(fields)
    // provider 报错（AI_APICallError 等）会把整个请求体——含全部对话上下文——
    // 序列化进 fields，单条可达 2.4MB，曾把审计库撑到 700MB+。审计正文
    // （scope/message/level/session/时间）完整保留，fields 只是补充诊断信息，
    // 超限截断为预览；fields 不参与哈希链，截断不破坏审计完整性。
    if (json.length > MAX_FIELDS_JSON_CHARS) {
      return {
        __truncated: `fields 序列化后 ${json.length} 字符，超过 ${MAX_FIELDS_JSON_CHARS} 上限，仅保留预览`,
        __preview: json.slice(0, FIELDS_PREVIEW_CHARS),
      }
    }
    return fields
  } catch {
    return { __unserializable: "fields 无法序列化，已省略" }
  }
}

/**
 * 把一条错误写入 error_audit。数据库不可用则静默跳过，写入失败只记 debug。
 *
 * 单独导出而不是内联进 logError，是为了让核心层不必知道数据库的存在：
 * 应用启动时（能拿到 Database.Service 的地方）调用 setErrorAuditSink 注入即可，
 * 未注入时 logError 行为与改动前完全一致。
 */
export const writeErrorAudit = (record: ErrorAuditRecord) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    // 这张表没有专用 ID 前缀（按 scope/时间查询，不需要有序 ID），
    // 用 UUID 避免为了一个主键去动 id.ts 的前缀表。
    const id = randomUUID()
    const level = record.level ?? "error"
    const timeCreated = Date.now()
    // 哈希链：取上一条摘要作为本条 prev_hash（取不到则用链首哨兵）
    const last = (yield* db
      .get<{ hash: string }>(
        sql`SELECT \`entry_hash\` AS hash FROM \`error_audit\` ORDER BY \`time_created\` DESC, \`id\` DESC LIMIT 1`,
      )
      .pipe(Effect.catchCause(() => Effect.succeed(undefined)))) as { hash?: string } | undefined
    const prevHash = last?.hash ?? AUDIT_CHAIN_SEED
    const entryHash = auditEntryHash({
      prevHash,
      id,
      scope: record.scope,
      message: record.message,
      level,
      timeCreated,
    })
    yield* db
      .insert(ErrorAuditTable)
      .values({
        id,
        session_id: record.sessionID ?? null,
        scope: record.scope,
        message: record.message,
        level,
        fields: encodeFields(record.fields) ?? null,
        time_created: timeCreated,
        prev_hash: prevHash,
        entry_hash: entryHash,
      })
      .run()
  }).pipe(
    // 数据库没开（CLI 早期、测试、单次命令）或写入本身出错时，一律静默跳过。
    // catchCause 同时覆盖 typed failure 与 defect，这里不需要再补 catchAllDefect：
    // 记录错误本身绝不能成为新的故障源。
    Effect.catchCause((cause) => Effect.logDebug("error_audit 写入跳过", { cause })),
    Effect.asVoid,
  )

let sink: ((record: ErrorAuditRecord) => void) | undefined

/** 应用启动时注入落库通道；传 undefined 取消（测试隔离用）。 */
export function setErrorAuditSink(next: ((record: ErrorAuditRecord) => void) | undefined) {
  sink = next
}

/** 当前是否已接入落库。测试可据此断言接线状态。 */
export const hasErrorAuditSink = () => sink !== undefined

/**
 * 落库入口。sink 未注入或调用中抛错都不影响主流程——logError 永远先输出控制台，
 * 落库只是可选增强。这里用 queueMicrotask 让写库完全脱离调用栈，避免把
 * 「记一条错误」的耗时算到业务路径上。
 */
/**
 * 审查修复 P1-5：落库前对 fields 与 message 做凭据脱敏，
 * 防止 URL 中的 token/签名或 Authorization 头以明文进入 error_audit 表。
 */
const SECRET_KEY_PATTERN = /(?:api.?key|secret|password|token$|authorization$|cookie$|credential|private.?key)/i

export function redactAuditString(input: string): string {
  let out = input.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1***")
  // URL 查询串中的凭据参数：?token=xxx / ?api_key=xxx
  out = out.replace(/([?&][A-Za-z0-9_.-]*(?:token|key|secret|password|signature|sig)=)[^&\s"']+/gi, "$1***")
  return out
}

export function redactAuditFields(fields: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!fields) return fields
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return redactAuditString(value)
    if (Array.isArray(value)) return value.map(walk)
    if (value === null || typeof value !== "object") return value
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => {
        if (SECRET_KEY_PATTERN.test(key) && typeof item === "string") return [key, "***"]
        return [key, walk(item)]
      }),
    )
  }
  return walk(fields) as Record<string, unknown>
}

export function dispatchErrorAudit(record: ErrorAuditRecord) {
  const current = sink
  if (!current) return
  // 去重：同一 scope+level+message 在窗口期内只落库一次
  const key = dedupeKey(record)
  const now = Date.now()
  const last = dedupeMap.get(key)
  if (last !== undefined && now - last < DEDUPE_WINDOW_MS) return
  dedupeMap.set(key, now)
  pruneDedupe(now)
  const safeRecord: ErrorAuditRecord = {
    ...record,
    message: redactAuditString(record.message),
    fields: redactAuditFields(record.fields),
  }
  try {
    queueMicrotask(() => {
      try {
        current(safeRecord)
      } catch {
        // 落库通道自身失败：无处可去，也不该递归上报。
      }
    })
  } catch {
    // queueMicrotask 不可用（极老运行时）：静默放弃。
  }
}
