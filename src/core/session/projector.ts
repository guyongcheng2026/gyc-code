export * as SessionProjector from "./projector"

import { and, desc, eq, gt, or, sql } from "drizzle-orm"
import { DateTime, Effect, Layer, Schema } from "effect"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { makeGlobalNode } from "../effect/app-node"
import { SessionEvent } from "./event"
import { SessionV1 } from "../v1/session"
import { WorkspaceTable } from "../control-plane/workspace.sql"
import { SessionMessage } from "./message"
import { SessionMessageUpdater } from "./message-updater"
import { SessionInput } from "./input"
import { WorkspaceV2 } from "../workspace"
import { SessionContextEpoch } from "./context-epoch"
import { MessageTable, PartTable, SessionInputTable, SessionMessageTable, SessionTable, CostLedgerTable } from "./sql"
import { ModelV2 } from "../model"
import { ProviderV2 } from "../provider"
import type { DeepMutable } from "../schema"
import { MessageID } from "../v1/session"
import { SessionSchema } from "./schema"
import * as TaskProjector from "./task-projector"

type DatabaseService = Database.Interface["db"]

const decodeMessage = Schema.decodeUnknownSync(SessionMessage.Message)
const encodeMessage = Schema.encodeSync(SessionMessage.Message)

export class SessionAlreadyProjected extends Error {}

type Usage = {
  cost: number
  tokens: {
    input: number
    output: number
    reasoning: number
    cache: { read: number; write: number }
  }
  /**
   * C-08：本 step 是压缩开销。费用照样进 cost_ledger / session.cost（钱确实花了），
   * 但不计入 task.cost —— 压缩是维持会话的固定开销，不是本轮任务的产出。
   */
  compaction?: boolean
  /**
   * A-28-1：成本口径。v1 已在 SessionV1 里算出 provider 实报值（session.ts:407），
   * 但此前 usage() 只取 cost/tokens 把口径丢了，ledger 一律记 estimated。
   * 结果是实报与估算混在一张表里无法对账，也看不出账单与本地估算的差。
   */
  costSource?: "provider-reported" | "estimated"
}

function usage(part: (typeof SessionV1.Event.PartUpdated.Type)["data"]["part"] | unknown): Usage | undefined {
  if (typeof part !== "object" || part === null) return undefined
  const value = part as Record<string, unknown>
  if (value.type !== "step-finish") return undefined
  if (!("cost" in value) || !("tokens" in value)) return undefined
  return {
    cost: value.cost as Usage["cost"],
    tokens: value.tokens as Usage["tokens"],
    compaction: value.compaction === true ? true : undefined,
    // A-28-1：只认 provider 实报这一个权威口径，其余一律 estimated
    costSource: value.costSource === "provider-reported" ? "provider-reported" : "estimated",
  }
}

function sessionRow(info: SessionV1.SessionInfo): typeof SessionTable.$inferInsert {
  return {
    id: info.id,
    project_id: info.projectID,
    workspace_id: info.workspaceID ?? null,
    parent_id: info.parentID,
    slug: info.slug,
    directory: info.directory,
    path: info.path,
    title: info.title,
    agent: info.agent,
    model: info.model,
    version: info.version,
    summary_additions: info.summary?.additions,
    summary_deletions: info.summary?.deletions,
    summary_files: info.summary?.files,
    summary_diffs: info.summary?.diffs ? [...info.summary.diffs] : undefined,
    metadata: info.metadata,
    cost: info.cost ?? 0,
    tokens_input: (info.tokens ?? { input: 0 }).input,
    tokens_output: (info.tokens ?? { output: 0 }).output,
    tokens_reasoning: (info.tokens ?? { reasoning: 0 }).reasoning,
    tokens_cache_read: (info.tokens ?? { cache: { read: 0 } }).cache.read,
    tokens_cache_write: (info.tokens ?? { cache: { write: 0 } }).cache.write,
    revert: info.revert ? { ...info.revert, messageID: SessionMessage.ID.make(info.revert.messageID) } : null,
    permission: info.permission ? [...info.permission] : undefined,
    time_created: info.time.created,
    time_updated: info.time.updated,
    time_compacting: info.time.compacting,
    time_archived: info.time.archived,
  }
}

function messageData(
  info: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["info"],
): typeof MessageTable.$inferInsert.data {
  const { id: _, sessionID: __, ...rest } = info
  return rest as DeepMutable<typeof rest>
}

function partData(part: (typeof SessionV1.Event.PartUpdated.Type)["data"]["part"]): typeof PartTable.$inferInsert.data {
  const { id: _, messageID: __, sessionID: ___, ...rest } = part
  return rest as DeepMutable<typeof rest>
}

/**
 * 祖先链上卷深度上限。parent_id 是普通可写字段，理论上可被构造成环；上卷必须
 * 自带深度闸门，否则一次事件投影就能把数据库拖进死循环。
 */
const ROLLUP_MAX_DEPTH = 32

type SessionIDLike = (typeof SessionV1.Event.MessageUpdated.Type)["data"]["sessionID"]

/** 该 session 的所有祖先 id（不含自身，从近到远）。 */
function ancestorChain(db: DatabaseService, sessionID: SessionIDLike): Effect.Effect<SessionIDLike[]> {
  return Effect.gen(function* () {
    // 从 sessionID 的父节点起步，自身绝不进入结果 —— 否则上卷会把自身再计一次。
    const row = yield* db
      .select({ parent_id: SessionTable.parent_id })
      .from(SessionTable)
      .where(eq(SessionTable.id, sessionID))
      .get()
      .pipe(Effect.orDie)
    return yield* walkUp(db, row?.parent_id ?? null, [String(sessionID)], 0)
  })
}

function walkUp(
  db: DatabaseService,
  start: SessionIDLike | null,
  seen: readonly string[],
  depth: number,
): Effect.Effect<SessionIDLike[], never, never> {
  if (!start || depth >= ROLLUP_MAX_DEPTH || seen.includes(start)) return Effect.succeed([])
  return Effect.gen(function* () {
    const row = yield* db
      .select({ parent_id: SessionTable.parent_id })
      .from(SessionTable)
      .where(eq(SessionTable.id, start))
      .get()
      .pipe(Effect.orDie)
    // 会话已不存在：链到此为止（其自身的用量由它自己的投影负责）
    if (!row) return [start] as SessionIDLike[]
    const rest = yield* walkUp(db, row.parent_id ?? null, [...seen, start], depth + 1)
    return [start, ...rest]
  })
}

/**
 * 逐级向父会话累加用量。
 *
 * 2026-09-30（每任务成本 P0）：此前 applyUsage 只写 sessionID 自身那一行，而
 * 子代理跑在**独立 session**（tool/task.ts:165-181），其花费落子会话的 cost 列。
 * 全仓没有任何向上遍历 parent_id 的代码，于是父任务 spawn 5 个子代理时，父
 * session.cost 漏掉 5 份全额 —— 谷总看到的「这个任务花了多少」实际是下限，
 * 子代理越多低估越严重。
 *
 * 现把同一增量逐级上卷到所有祖先。注意 sign 必须一起传递：消息被改写/删除时
 * 走的是 -1 回退（见下方 PartUpdated / PartRemoved 投影），若只回退自身不回退
 * 祖先，父子两侧会永久性对不上账。
 *
 * 配套要求：所有「全表求和」的聚合（store.ts costStats、sidebar）必须改为只
 * 统计根会话，否则父子各算一遍会重复计数。
 */
function rollupUsage(
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionIDLike,
  value: Usage,
  sign: number,
  key?: string,
) {
  return ancestorChain(db, sessionID).pipe(
    Effect.flatMap((chain) =>
      Effect.forEach(chain, (ancestorID) => addUsageRow(db, events, ancestorID, value, sign, key), {
        concurrency: 1,
        discard: true,
      }),
    ),
  )
}

/**
 * C-05 幂等键在 ledger.metadata 中的固定序列化形式。
 *
 * 只放一个字段是刻意的：去重是拿 metadata 列做等值比较，比较的是落库后的
 * 字符串，多字段的键序一旦变化，去重会静默失效并重新开始重复计费。
 * 无幂等键时仍写 {}，与本改动前的行为完全一致。
 */
const idempotencyMetadata = (key: string | undefined): Record<string, unknown> =>
  key === undefined ? {} : { idempotency: key }

function addUsageRow(
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionIDLike,
  value: Usage,
  sign: number,
  key?: string,
) {
  return Effect.gen(function* () {
    // Check if session exists first
    const session = yield* db
      .select({ id: SessionTable.id })
      .from(SessionTable)
      .where(eq(SessionTable.id, sessionID))
      .get()
      .pipe(Effect.orDie)
    if (!session) return

    // C-05 幂等：流水只增不回退，session.cost 也就没有 -1 兜底可依赖。
    // 投影重放（init-projectors / sync.replay）会把同一条 PartUpdated 再跑一遍，
    // 没有幂等键就重复计费，且重复几次取决于重放几次——账单随重放漂移。
    // 以 callID/partID 为幂等键：命中已记账的条目就整段跳过（流水与 session.cost 都不动）。
    if (key !== undefined) {
      const seen = yield* db
        .select({ id: CostLedgerTable.id })
        .from(CostLedgerTable)
        .where(
          and(
            eq(CostLedgerTable.session_id, sessionID as SessionSchema.ID),
            eq(CostLedgerTable.metadata, idempotencyMetadata(key)),
          ),
        )
        .get()
        .pipe(Effect.orDie)
      if (seen) return
    }

    // C-05: append-only cost ledger — always insert positive entry.
    // C-08: 压缩开销用 event_type="compaction" 标记，报表可单列（钱确实花了）。
    yield* db
      .insert(CostLedgerTable)
      .values({
        session_id: sessionID as SessionSchema.ID,
        event_type: value.compaction ? ("compaction" as const) : ("usage" as const),
        cost_usd: value.cost,
        tokens_input: value.tokens.input,
        tokens_output: value.tokens.output,
        tokens_cache_read: value.tokens.cache.read,
        tokens_cache_write: value.tokens.cache.write,
        tokens_reasoning: value.tokens.reasoning,
        // A-28-1：旧事件可能没有该字段，回落 estimated（不是 unknown ——
// unknown 会让「没标记」和「确实查不到来源」混为一谈）
        cost_source: value.costSource === "provider-reported" ? ("provider-reported" as const) : ("estimated" as const),
        metadata: idempotencyMetadata(key),
      } as typeof CostLedgerTable.$inferInsert)
      .execute()
      .pipe(Effect.orDie)

    // Session table: only positive increments (no rollback)
    yield* db
      .update(SessionTable)
      .set({
        cost: sql`${SessionTable.cost} + ${value.cost}`,
        tokens_input: sql`${SessionTable.tokens_input} + ${value.tokens.input}`,
        tokens_output: sql`${SessionTable.tokens_output} + ${value.tokens.output}`,
        tokens_reasoning: sql`${SessionTable.tokens_reasoning} + ${value.tokens.reasoning}`,
        tokens_cache_read: sql`${SessionTable.tokens_cache_read} + ${value.tokens.cache.read}`,
        tokens_cache_write: sql`${SessionTable.tokens_cache_write} + ${value.tokens.cache.write}`,
        time_updated: sql`${SessionTable.time_updated}`,
      })
      .where(eq(SessionTable.id, sessionID))
      .execute()
      .pipe(Effect.orDie)

    yield* broadcastUsage(events, db, sessionID)
  })
}

export function applyUsage(
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["sessionID"],
  value: Usage,
  sign = 1,
  /**
   * 幂等键（通常是 partID 或 callID）。C-05 的流水只增不回退，
   * 重投影必须靠它去重，否则同一笔费用会被反复累加。缺省表示不做去重。
   */
  key?: string,
) {
  return addUsageRow(db, events, sessionID, value, sign, key).pipe(
    Effect.andThen(() => rollupUsage(db, events, sessionID, value, 1, key)),
    // C-01：同一份增量同时落到当前打开的 task，「每任务成本」才有数据来源。
    // C-08：压缩开销除外 —— 它是会话固定开销，算进 task 会高估「一个 feature 的成本」，
    // 且压缩策略一变，成本曲线就出现无法解释的跳变。
    Effect.andThen(() =>
      value.compaction ? Effect.void : TaskProjector.applyTaskUsage(db, sessionID, value, 1),
    ),
  )
}

export function broadcastUsage(
  events: EventV2.Interface,
  db: DatabaseService,
  sessionID: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["sessionID"],
) {
  return Effect.gen(function* () {
    const row = yield* db
      .select()
      .from(SessionTable)
      .where(eq(SessionTable.id, sessionID))
      .get()
      .pipe(Effect.orDie)
    if (!row) return
    const info = sessionInfo(row)
    yield* events.publishLive(SessionV1.Event.Updated, { sessionID: info.id, info })
  }).pipe(Effect.catchCause(() => Effect.void))
}

function sessionInfo(row: typeof SessionTable.$inferSelect) {
  return SessionV1.SessionInfo.make({
    id: row.id,
    slug: row.slug,
    projectID: row.project_id,
    workspaceID: row.workspace_id ?? undefined,
    directory: row.directory,
    path: row.path ?? undefined,
    parentID: row.parent_id ?? undefined,
    title: row.title,
    agent: row.agent ?? undefined,
    model: row.model
      ? {
          id: ModelV2.ID.make(row.model.id),
          providerID: ProviderV2.ID.make(row.model.providerID),
          variant: row.model.variant,
        }
      : undefined,
    version: row.version,
    summary:
      row.summary_additions !== null || row.summary_deletions !== null || row.summary_files !== null
        ? {
            additions: row.summary_additions ?? 0,
            deletions: row.summary_deletions ?? 0,
            files: row.summary_files ?? 0,
            diffs: row.summary_diffs ?? undefined,
          }
        : undefined,
    cost: row.cost,
    tokens: {
      input: row.tokens_input,
      output: row.tokens_output,
      reasoning: row.tokens_reasoning,
      cache: { read: row.tokens_cache_read, write: row.tokens_cache_write },
    },
    metadata: row.metadata ?? undefined,
    revert: row.revert
      ? {
          messageID: SessionV1.MessageID.make(row.revert.messageID),
          partID: row.revert.partID ? SessionV1.PartID.make(row.revert.partID) : undefined,
          snapshot: row.revert.snapshot,
          diff: row.revert.diff,
        }
      : undefined,
    time: {
      created: row.time_created,
      updated: row.time_updated,
      compacting: row.time_compacting ?? undefined,
      archived: row.time_archived ?? undefined,
    },
  })
}

function run(db: DatabaseService, event: SessionEvent.Event): Effect.Effect<void, never, never> {
  return (Effect.gen(function* () {
    const decodeRow = (row: typeof SessionMessageTable.$inferSelect) =>
      decodeMessage({ ...row.data, id: row.id, type: row.type }) as SessionMessage.Message
    const updateMessage = (message: SessionMessage.Message) => {
      if (event.durable === undefined) return Effect.die("Durable Session event is missing aggregate sequence")
      const encoded = encodeMessage(message) as unknown as { id: string; type: string; data: Record<string, unknown> }
      const { id, type, ...data } = encoded
      return db
        .update(SessionMessageTable)
        .set({ type, time_created: DateTime.toEpochMillis(message.time.created), data } as unknown as typeof SessionMessageTable.$inferInsert)
        .where(
          and(
            eq(SessionMessageTable.id, SessionMessage.ID.make(id)),
            eq(SessionMessageTable.session_id, event.data.sessionID),
          ),
        )
        .run()
        .pipe(Effect.orDie)
    }
    const appendMessage = (message: SessionMessage.Message) => insertMessage(db, event, message)
    const adapter: SessionMessageUpdater.Adapter = {
      getCurrentAssistant() {
        return Effect.gen(function* () {
          // A newer turn supersedes stale incomplete rows; never resume an older assistant projection.
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(
              and(eq(SessionMessageTable.session_id, event.data.sessionID), eq(SessionMessageTable.type, "assistant")),
            )
            .orderBy(desc(SessionMessageTable.seq))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          const message = decodeRow(row)
          return message.type === "assistant" && !message.time.completed ? message : undefined
        })
      },
      getAssistant(messageID) {
        return Effect.gen(function* () {
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(
              and(
                eq(SessionMessageTable.id, messageID),
                eq(SessionMessageTable.session_id, event.data.sessionID),
                eq(SessionMessageTable.type, "assistant"),
              ),
            )
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          const message = decodeRow(row)
          return message.type === "assistant" ? message : undefined
        })
      },
      getCurrentShell(callID) {
        return Effect.gen(function* () {
          const rows = yield* db
            .select()
            .from(SessionMessageTable)
            .where(and(eq(SessionMessageTable.session_id, event.data.sessionID), eq(SessionMessageTable.type, "shell")))
            .orderBy(desc(SessionMessageTable.seq))
            .all()
            .pipe(Effect.orDie)
          return rows
            .map(decodeRow)
            .find((message): message is SessionMessage.Shell => message.type === "shell" && message.callID === callID)
        })
      },
      updateAssistant: updateMessage,
      updateShell: updateMessage,
      appendMessage,
    }
    yield* SessionMessageUpdater.update(adapter, event)
  }).pipe(Effect.orDie)) as Effect.Effect<void, never, never>
}

/** 任务标题取用户消息的首段文本，截断在写入时完成。 */
function userTitle(message: SessionMessage.Message): string {
  const parts = (message as { parts?: ReadonlyArray<{ type?: string; text?: string }> }).parts
  for (const part of parts ?? []) {
    if (part?.type === "text" && typeof part.text === "string" && part.text.trim() !== "") return part.text.trim()
  }
  return "(空任务)"
}

function insertMessage(db: DatabaseService, event: SessionEvent.Event, message: SessionMessage.Message) {
  if (event.durable === undefined) return Effect.die("Durable Session event is missing aggregate sequence")
  const encoded = encodeMessage(message) as unknown as { id: string; type: string; data: Record<string, unknown> }
  const { id, type, ...data } = encoded
    return db
    .insert(SessionMessageTable)
    .values({
      id: SessionMessage.ID.make(id),
      session_id: event.data.sessionID,
      type,
      seq: event.durable.seq,
      time_created: DateTime.toEpochMillis(message.time.created),
      data,
    } as unknown as typeof SessionMessageTable.$inferInsert)
.run()
    .pipe(
      Effect.orDie,
      Effect.asVoid,
      // C-01：用户消息即一个任务的开始；先结算上一条（用户连发两条时会走到这里）
      Effect.flatMap(() =>
        message.type === "user"
          ? TaskProjector.openTask(db, event.data.sessionID, MessageID.make(id), userTitle(message))
          : Effect.void,
      ),
    )
}

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    const { db } = yield* Database.Service
    yield* events.project(SessionV1.Event.Created, (event: any) =>
      Effect.gen(function* () {
        const stored = yield* db
          .insert(SessionTable)
          .values(sessionRow(event.data.info))
          .onConflictDoNothing()
          .returning({ sessionID: SessionTable.id })
          .get()
          .pipe(Effect.orDie)
        if (!stored) return yield* Effect.die(new SessionAlreadyProjected())
        if (event.data.info.workspaceID) {
          yield* db
            .update(WorkspaceTable)
            .set({ time_used: Date.now() })
            .where(eq(WorkspaceTable.id, event.data.info.workspaceID))
            .run()
            .pipe(Effect.orDie)
        }
      }),
    )
    yield* events.project(SessionV1.Event.Updated, (event: any) =>
      db
        .update(SessionTable)
        .set(sessionRow(event.data.info))
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie),
    )
    yield* events.project(SessionEvent.Moved, (event: any) =>
      Effect.gen(function* () {
        yield* db
          .update(SessionTable)
          .set({
            directory: event.data.location.directory,
            path: event.data.subdirectory,
            workspace_id: event.data.location.workspaceID ? WorkspaceV2.ID.make(event.data.location.workspaceID) : null,
            time_updated: DateTime.toEpochMillis(event.data.timestamp),
          })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
        yield* SessionContextEpoch.reset(db, event.data.sessionID)
      }),
    )
    yield* events.project(SessionV1.Event.Deleted, (event: any) =>
      db.delete(SessionTable).where(eq(SessionTable.id, event.data.sessionID)).run().pipe(Effect.orDie),
    )
    yield* events.project(SessionV1.Event.MessageUpdated, (event: any) =>
      Effect.gen(function* () {
        const time_created = event.data.info.time.created
        const id = event.data.info.id
        const sessionID = event.data.info.sessionID
        const data = messageData(event.data.info)
        yield* db
          .insert(MessageTable)
          .values({ id, session_id: sessionID, time_created, data })
          .onConflictDoUpdate({ target: MessageTable.id, set: { data } })
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionV1.Event.MessageRemoved, (event: any) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(PartTable)
          .where(and(eq(PartTable.message_id, event.data.messageID), eq(PartTable.session_id, event.data.sessionID)))
          .all()
          .pipe(Effect.orDie)
        for (const row of rows) {
          const previous = usage(row.data)
          // C-05: append-only, no rollback on message removal
        }
        yield* db
          .delete(MessageTable)
          .where(and(eq(MessageTable.id, event.data.messageID), eq(MessageTable.session_id, event.data.sessionID)))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionV1.Event.PartRemoved, (event: any) =>
      Effect.gen(function* () {
        const row = yield* db
          .select()
          .from(PartTable)
          .where(and(eq(PartTable.id, event.data.partID), eq(PartTable.session_id, event.data.sessionID)))
          .get()
          .pipe(Effect.orDie)
        const previous = row && usage(row.data)
        // C-05: append-only, no rollback on part removal
        yield* db
          .delete(PartTable)
          .where(and(eq(PartTable.id, event.data.partID), eq(PartTable.session_id, event.data.sessionID)))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionV1.Event.PartUpdated, (event: any) =>
      Effect.gen(function* () {
        const id = event.data.part.id
        const messageID = event.data.part.messageID
        const sessionID = event.data.part.sessionID
        const data = partData(event.data.part)
        const row = yield* db.select().from(PartTable).where(eq(PartTable.id, id)).get().pipe(Effect.orDie)
        yield* db
          .insert(PartTable)
          .values({ id, message_id: messageID, session_id: sessionID, time_created: event.data.time, data })
          .onConflictDoUpdate({ target: PartTable.id, set: { data } })
          .run()
          .pipe(Effect.orDie)
        const previous = row && usage(row.data)
        const next = usage(event.data.part)
        // C-05: append-only, no rollback on part update
        // C-05: append-only, no rollback on part update
        // 传 partID 作幂等键：同一条 part 的用量在重投影时只应计一次
        if (next) yield* applyUsage(db, events, sessionID, next, 1, id)
        // C-05：工具失败即判本轮任务失败，并记下第一处原因。此前没有任何地方
        // 记录「这轮到底成没成」，成功率只能靠人肉回看会话。
        const part = event.data.part as {
          type?: string
          tool?: string
          state?: { status?: string; error?: string }
        }
        const partState = part.state
        if (partState?.status === "error") {
          yield* TaskProjector.recordTaskError(db, sessionID, partState.error ?? `${part.tool ?? "工具"} 执行失败`)
        }
      }),
    )
    yield* events.project(SessionEvent.AgentSwitched, (event: any) =>
      db
        .update(SessionTable)
        .set({ agent: event.data.agent, time_updated: DateTime.toEpochMillis(event.data.timestamp) })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie, Effect.andThen(run(db, event))),
    )
    yield* events.project(SessionEvent.ModelSwitched, (event: any) =>
      Effect.gen(function* () {
        yield* db
          .update(SessionTable)
          .set({ model: event.data.model, time_updated: DateTime.toEpochMillis(event.data.timestamp) })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
        yield* run(db, event)
      }),
    )
    yield* events.project(SessionEvent.Prompted, (event: any) =>
      Effect.gen(function* () {
        if (event.durable === undefined) return yield* Effect.die("Durable Session event is missing aggregate sequence")
        yield* SessionInput.projectPrompted(db, {
          id: event.data.messageID,
          sessionID: event.data.sessionID,
          prompt: event.data.prompt,
          delivery: event.data.delivery,
          timeCreated: event.data.timestamp,
          promotedSeq: event.durable.seq,
        })
        yield* run(db, event)
      }),
    )
    yield* events.project(SessionEvent.PromptAdmitted, (event: any) =>
      Effect.gen(function* () {
        if (event.durable === undefined) return yield* Effect.die("Durable Session event is missing aggregate sequence")
        yield* SessionInput.projectAdmitted(db, {
          admittedSeq: event.durable.seq,
          id: event.data.messageID,
          sessionID: event.data.sessionID,
          prompt: event.data.prompt,
          delivery: event.data.delivery,
          timeCreated: event.data.timestamp,
        })
      }),
    )
    yield* events.project(SessionEvent.ContextUpdated, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Synthetic, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Shell.Started, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Shell.Ended, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Step.Started, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Step.Ended, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Step.Failed, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Text.Started, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Text.Ended, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Tool.Input.Started, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Tool.Input.Ended, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Tool.Called, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Tool.Progress, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Tool.Success, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Tool.Failed, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Reasoning.Started, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Reasoning.Ended, (event: any) => run(db, event))
    // yield* events.project(SessionEvent.Retried, (event: any) => run(db, event))
    yield* events.project(SessionEvent.Compaction.Ended, (event: any) => run(db, event))
    yield* events.project(SessionEvent.RevertEvent.Staged, (event: any) =>
      db
        .update(SessionTable)
        .set({
          revert: { ...event.data.revert, files: event.data.revert.files ? [...event.data.revert.files] : undefined },
          time_updated: DateTime.toEpochMillis(event.data.timestamp),
        })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie, Effect.asVoid),
    )
    yield* events.project(SessionEvent.RevertEvent.Cleared, (event: any) =>
      db
        .update(SessionTable)
        .set({ revert: null, time_updated: DateTime.toEpochMillis(event.data.timestamp) })
        .where(eq(SessionTable.id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie, Effect.asVoid),
    )
    yield* events.project(SessionEvent.RevertEvent.Committed, (event: any) =>
      Effect.gen(function* () {
        const boundary = yield* db
          .select({ seq: SessionMessageTable.seq })
          .from(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, event.data.sessionID),
              eq(SessionMessageTable.id, event.data.messageID),
            ),
          )
          .get()
          .pipe(Effect.orDie)
        if (!boundary) return yield* Effect.die(`Revert boundary message not found: ${event.data.messageID}`)
        yield* db
          .delete(SessionMessageTable)
          .where(
            and(eq(SessionMessageTable.session_id, event.data.sessionID), gt(SessionMessageTable.seq, boundary.seq)),
          )
          .run()
          .pipe(Effect.orDie)
        yield* db
          .delete(SessionInputTable)
          .where(
            and(
              eq(SessionInputTable.session_id, event.data.sessionID),
              or(gt(SessionInputTable.admitted_seq, boundary.seq), gt(SessionInputTable.promoted_seq, boundary.seq)),
            ),
          )
          .run()
          .pipe(Effect.orDie)
        yield* db
          .update(SessionTable)
          .set({ revert: null, time_updated: DateTime.toEpochMillis(event.data.timestamp) })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
        yield* SessionContextEpoch.reset(db, event.data.sessionID)
      }),
    )
  }),
)

export const node = makeGlobalNode({ name: "session-projector", layer, deps: [EventV2.node, Database.node] })
