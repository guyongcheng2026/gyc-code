export * as SessionStore from "./store"

import { eq } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
import { Database } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { SessionHistory } from "./history"
import { MessageDecodeError } from "./error"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { SessionMessageTable, SessionTable } from "./sql"
import { fromRow } from "./info"

export interface Interface {
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<SessionSchema.Info | undefined>
  readonly context: (sessionID: SessionSchema.ID) => Effect.Effect<SessionMessage.Message[], MessageDecodeError>
  readonly runnerContext: (
    sessionID: SessionSchema.ID,
    baselineSeq: number,
  ) => Effect.Effect<SessionMessage.Message[], MessageDecodeError>
  readonly message: (
    messageID: SessionMessage.ID,
  ) => Effect.Effect<{ readonly sessionID: SessionSchema.ID; readonly message: SessionMessage.Message } | undefined>
  readonly costStats: () => Effect.Effect<{
    readonly totalCost: number
    readonly totalTokens: {
      input: number
      output: number
      reasoning: number
      cache: { read: number; write: number }
    }
    readonly sessionCount: number
    readonly byModel: Record<string, { cost: number; tokens: number }>
  }>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/v2/SessionStore") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const decodeMessage = Schema.decodeUnknownEffect(SessionMessage.Message)

    return Service.of({
      get: Effect.fn("SessionStore.get")(function* (sessionID) {
        const row = yield* db
          .select()
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.catch(() => Effect.succeed(undefined)))
        return row ? fromRow(row) : undefined
      }),
      context: Effect.fn("SessionStore.context")(function* (sessionID) {
        return yield* SessionHistory.load(db, sessionID)
      }),
      runnerContext: Effect.fn("SessionStore.runnerContext")(function* (sessionID, baselineSeq) {
        return yield* SessionHistory.loadForRunner(db, sessionID, baselineSeq)
      }),
      message: Effect.fn("SessionStore.message")(function* (messageID) {
        const row = yield* db
          .select()
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.id, messageID))
          .get()
          .pipe(Effect.catch(() => Effect.succeed(undefined)))
        if (!row) return undefined
        const message = yield* decodeMessage({ ...row.data, id: row.id, type: row.type }).pipe(
          Effect.catch(() => Effect.succeed(undefined)),
        )
        if (!message) return undefined
        return {
          sessionID: SessionSchema.ID.make(row.session_id),
          message,
        }
      }),
      costStats: Effect.fn("SessionStore.costStats")(function* () {
        // 2026-09-30（每任务成本 P0）：applyUsage 现已把子代理用量逐级上卷到祖先
        // （projector.ts rollupUsage），因此父会话的 cost 已包含整棵子树。若这里
        // 仍对全表求和，父子两侧会被各算一遍，统计值翻倍。
        // 只统计「根会话」——自身无父，或父会话已不存在（孤儿）。每棵会话树有且
        // 只有一个根，根的 cost 即该树的真实总量。
        //
        // 已知偏差（**不是待修缺陷，别再当 bug 报**）：上卷（rollupUsage）是
        // 2026-09-30 才有的，此前创建的子会话其 cost 从未进入父会话，故这部分
        // 在本口径下被低估。实测约占总额 8%，且随时间不再增长。
        // 不能用一次回填迁移抹平：session.cost 是不含事件标识的累加量，无法区分
        // 哪一部分已上卷、哪一部分没有——按日期猜测会把跨日期仍活跃的会话算两遍。
        // 要精确重建只能从 cost_ledger 重放，而账本 2026-10-01 才起，更早的账已丢。
        // 新数据不受影响：上卷对一切 2026-09-30 之后记录的用量都生效。
        const rows = yield* db
          .select({
            id: SessionTable.id,
            cost: SessionTable.cost,
            tokens_input: SessionTable.tokens_input,
            tokens_output: SessionTable.tokens_output,
            tokens_reasoning: SessionTable.tokens_reasoning,
            tokens_cache_read: SessionTable.tokens_cache_read,
            tokens_cache_write: SessionTable.tokens_cache_write,
            model: SessionTable.model,
            parent_id: SessionTable.parent_id,
          })
          .from(SessionTable)
          .all()
          .pipe(Effect.catch(() => Effect.succeed([])))

        const ids = new Set(rows.map((row) => row.id as string))
        const isRoot = (row: (typeof rows)[number]) =>
          row.parent_id === null || row.parent_id === undefined || !ids.has(row.parent_id)
        const roots = rows.filter(isRoot)

        let totalCost = 0
        let totalInput = 0
        let totalOutput = 0
        let totalReasoning = 0
        let totalCacheRead = 0
        let totalCacheWrite = 0
        const byModel: Record<string, { cost: number; tokens: number }> = {}

        for (const row of roots) {
          totalCost += row.cost ?? 0
          totalInput += row.tokens_input ?? 0
          totalOutput += row.tokens_output ?? 0
          totalReasoning += row.tokens_reasoning ?? 0
          totalCacheRead += row.tokens_cache_read ?? 0
          totalCacheWrite += row.tokens_cache_write ?? 0

          const model = row.model as { providerID?: string; id?: string } | null
          const modelKey = model?.providerID && model.id ? `${model.providerID}/${model.id}` : "unknown"
          if (!byModel[modelKey]) byModel[modelKey] = { cost: 0, tokens: 0 }
          byModel[modelKey].cost += row.cost ?? 0
          byModel[modelKey].tokens += (row.tokens_input ?? 0) + (row.tokens_output ?? 0) + (row.tokens_reasoning ?? 0)
        }

        return {
          totalCost,
          totalTokens: {
            input: totalInput,
            output: totalOutput,
            reasoning: totalReasoning,
            cache: { read: totalCacheRead, write: totalCacheWrite },
          },
          sessionCount: roots.length,
          byModel,
        }
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
