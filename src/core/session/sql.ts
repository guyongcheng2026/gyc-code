import { sqliteTable, text, integer, index, primaryKey, real, uniqueIndex } from "drizzle-orm/sqlite-core"
import * as DatabasePath from "../database/path"
import { ProjectTable } from "../project/sql"
import type { SessionMessage } from "./message"
import type { Prompt } from "./prompt"
import type { SessionInput } from "./input"
import type { Snapshot } from "../snapshot"
import { PermissionV1 } from "../v1/permission"
import { ProjectV2 } from "../project"
import type { SessionSchema } from "./schema"
import type { MessageID, PartID, SessionV1 } from "../v1/session"
import { WorkspaceV2 } from "../workspace"
import { Timestamps } from "../database/schema.sql"
import type { SystemContext } from "../system-context/index"
import type { Revert } from "@gyccode/schema/revert"

type SessionMessageData = Omit<(typeof SessionMessage.Message)["Encoded"], "type" | "id">
type V1MessageData = Omit<SessionV1.Info, "id" | "sessionID">
type V1PartData = Omit<SessionV1.Part, "id" | "sessionID" | "messageID">

export const SessionTable = sqliteTable(
  "session",
  {
    id: text().$type<SessionSchema.ID>().primaryKey(),
    project_id: text()
      .$type<ProjectV2.ID>()
      .notNull()
      .references(() => ProjectTable.id, { onDelete: "cascade" }),
    workspace_id: text().$type<WorkspaceV2.ID>(),
    parent_id: text().$type<SessionSchema.ID>(),
    slug: text().notNull(),
    directory: DatabasePath.directoryColumn().notNull(),
    path: DatabasePath.pathColumn(),
    title: text().notNull(),
    version: text().notNull(),
    share_url: text(),
    summary_additions: integer(),
    summary_deletions: integer(),
    summary_files: integer(),
    summary_diffs: text({ mode: "json" }).$type<Snapshot.LegacyFileDiff[]>(),
    metadata: text({ mode: "json" }).$type<Record<string, unknown>>(),
    cost: real().notNull().default(0),
    tokens_input: integer().notNull().default(0),
    tokens_output: integer().notNull().default(0),
    tokens_reasoning: integer().notNull().default(0),
    tokens_cache_read: integer().notNull().default(0),
    tokens_cache_write: integer().notNull().default(0),
    revert: text({ mode: "json" }).$type<Revert.State>(),
    permission: text({ mode: "json" }).$type<PermissionV1.Ruleset>(),
    agent: text(),
    model: text({ mode: "json" }).$type<{
      id: string
      providerID: string
      variant?: string
    }>(),
    ...Timestamps,
    time_compacting: integer(),
    time_archived: integer(),
  },
  (table) => [
    index("session_project_idx").on(table.project_id),
    index("session_workspace_idx").on(table.workspace_id),
    index("session_parent_idx").on(table.parent_id),
  ],
)

export const MessageTable = sqliteTable(
  "message",
  {
    id: text().$type<MessageID>().primaryKey(),
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    ...Timestamps,
    data: text({ mode: "json" }).notNull().$type<V1MessageData>(),
  },
  (table) => [index("message_session_time_created_id_idx").on(table.session_id, table.time_created, table.id)],
)

export const PartTable = sqliteTable(
  "part",
  {
    id: text().$type<PartID>().primaryKey(),
    message_id: text()
      .$type<MessageID>()
      .notNull()
      .references(() => MessageTable.id, { onDelete: "cascade" }),
    session_id: text().$type<SessionSchema.ID>().notNull(),
    ...Timestamps,
    data: text({ mode: "json" }).notNull().$type<V1PartData>(),
  },
  (table) => [
    index("part_message_id_id_idx").on(table.message_id, table.id),
    index("part_session_idx").on(table.session_id),
  ],
)

export const TodoTable = sqliteTable(
  "todo",
  {
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    content: text().notNull(),
    status: text().notNull(),
    priority: text().notNull(),
    position: integer().notNull(),
    ...Timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.session_id, table.position] }),
    index("todo_session_idx").on(table.session_id),
  ],
)

/**
 * 2026-09-30（每任务真实成本 P0 / C-01）：此前成本只有会话与消息两个粒度，
 * 「完成一个 feature 花多少钱」根本算不出来——任务既没有实体，也没有成败标记。
 * 一条 task = 一个用户轮次（由 projector 在收到用户消息时开、该轮结束时结算）。
 */
export const TaskTable = sqliteTable(
  "task",
  {
    id: text().$type<string>().primaryKey(),
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    /** 开场的用户消息，task 的锚点 */
    message_id: text().$type<MessageID>().notNull(),
    title: text().notNull(),
    /** running / success / failed：判定依据是该轮 assistant 是否留下 error part */
    status: text().notNull(),
    /** 失败原因摘要（第一个 error part 的标题），无则为空 */
    error: text(),
    /** 任务开启时的会话成本快照，结算时 task.cost = session.cost - start_cost */
    start_cost: real().notNull().default(0),
    cost: real().notNull(),
    tokens_input: integer().notNull(),
    tokens_output: integer().notNull(),
    tokens_cache_read: integer().notNull(),
    tokens_cache_write: integer().notNull(),
    ...Timestamps,
    time_completed: integer(),
  },
  (table) => [
    index("task_session_idx").on(table.session_id),
    index("task_created_idx").on(table.time_created),
  ],
)

export const SessionMessageTable = sqliteTable(
  "session_message",
  {
    id: text().$type<SessionMessage.ID>().primaryKey(),
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    type: text().$type<SessionMessage.Type>().notNull(),
    seq: integer().notNull(),
    ...Timestamps,
    data: text({ mode: "json" }).notNull().$type<SessionMessageData>(),
  },
  (table) => [
    uniqueIndex("session_message_session_seq_idx").on(table.session_id, table.seq),
    index("session_message_session_type_seq_idx").on(table.session_id, table.type, table.seq),
    index("session_message_session_time_created_id_idx").on(table.session_id, table.time_created, table.id),
    index("session_message_time_created_idx").on(table.time_created),
  ],
)

export const SessionInputTable = sqliteTable(
  "session_input",
  {
    id: text().$type<SessionMessage.ID>().primaryKey(),
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    prompt: text({ mode: "json" }).notNull().$type<Prompt>(),
    delivery: text().$type<SessionInput.Delivery>().notNull(),
    admitted_seq: integer().notNull(),
    promoted_seq: integer(),
    time_created: integer()
      .notNull()
      .$default(() => Date.now()),
  },
  (table) => [
    index("session_input_session_pending_delivery_seq_idx").on(
      table.session_id,
      table.promoted_seq,
      table.delivery,
      table.admitted_seq,
    ),
    uniqueIndex("session_input_session_admitted_seq_idx").on(table.session_id, table.admitted_seq),
    uniqueIndex("session_input_session_promoted_seq_idx").on(table.session_id, table.promoted_seq),
  ],
)

export const CostLedgerTable = sqliteTable(
  "cost_ledger",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    session_id: text().$type<SessionSchema.ID>().notNull(),
    task_id: text().$type<string>(),
    event_type: text().notNull(),
    cost_usd: real().notNull(),
    tokens_input: integer().notNull().default(0),
    tokens_output: integer().notNull().default(0),
    tokens_cache_read: integer().notNull().default(0),
    tokens_cache_write: integer().notNull().default(0),
    tokens_reasoning: integer().notNull().default(0),
    cost_source: text().notNull().default("estimated"),
    metadata: text({ mode: "json" }).$type<Record<string, unknown>>(),
    time_created: integer().notNull().$default(() => Date.now()),
  },
  (table) => [
    index("idx_cost_ledger_session_time").on(table.session_id, table.time_created),
    index("idx_cost_ledger_task").on(table.task_id),
  ],
)

/**
 * A-5（对标指标 22 · 审计日志）：权限拒绝流水。
 *
 * 回答「哪些命令反复被拒 / 被谁拒的」这类问题——Claude Code 有同名遥测，
 * 此前 gyc 的拒绝只存在于内存 pending 与日志里，进程结束即丢。
 */
export const PermissionDenialTable = sqliteTable(
  "permission_denials",
  {
    id: text().primaryKey(),
    session_id: text().$type<SessionSchema.ID>(),
    permission: text().notNull(),
    patterns: text({ mode: "json" }).$type<string[]>().notNull(),
    reason: text().notNull(),
    time_created: integer().notNull().$default(() => Date.now()),
  },
  (table) => [index("idx_permission_denials_session_time").on(table.session_id, table.time_created)],
)

/**
 * 结构化错误落库表。
 *
 * 控制台输出不持久、也不带会话维度，进程一关就没法回答「昨晚那批失败到底是哪些
 * scope」。写入方是 logError，append-only，无外键——很多调用点在会话之外。
 */
export const ErrorAuditTable = sqliteTable(
  "error_audit",
  {
    id: text().primaryKey(),
    session_id: text().$type<SessionSchema.ID>(),
    scope: text().notNull(),
    message: text().notNull(),
    level: text().notNull().$default(() => "error"),
    fields: text({ mode: "json" }).$type<Record<string, unknown>>(),
    time_created: integer().notNull().$default(() => Date.now()),
    // 等保 8.1.4.3 d：哈希链（上一条摘要 + 本条摘要），防未预期的删除/修改
    prev_hash: text().notNull().$default(() => ""),
    entry_hash: text().notNull().$default(() => ""),
  },
  (table) => [
    index("idx_error_audit_scope_time").on(table.scope, table.time_created),
    index("idx_error_audit_session_time").on(table.session_id, table.time_created),
    index("idx_error_audit_level_time").on(table.level, table.time_created),
  ],
)

export const SessionContextEpochTable = sqliteTable("session_context_epoch", {
  session_id: text()
    .$type<SessionSchema.ID>()
    .primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  baseline: text().notNull(),
  snapshot: text({ mode: "json" }).notNull().$type<SystemContext.Snapshot>(),
  baseline_seq: integer().notNull(),
})
