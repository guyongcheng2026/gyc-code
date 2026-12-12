// 决策轨迹持久化：把每一步模型推理 / 工具调用 / 权限决策的 span 与成本
// 写入 decision_trace 表，供端到端成本归因与决策回溯。
import { Context, Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "../database/database"
import { parseJsonPayload } from "./json-payload"
import { makeGlobalNode } from "../effect/app-node"

export type RecordInput = {
  sessionID?: string
  stepType: "llm" | "tool" | "permission"
  traceID: string
  spanID: string
  messageID?: string
  toolName?: string
  costUSD: number
  tokensInput: number
  tokensOutput: number
  tokensReasoning: number
  tokensCacheRead: number
  tokensCacheWrite: number
}

/** 单条决策轨迹（归因查询返回的扁平结构）。 */
export type TraceRow = {
  stepType: "llm" | "tool" | "permission"
  toolName?: string
  costUSD: number
  tokensInput: number
  tokensOutput: number
  timeCreated: number
}

/** 成本归因聚合桶：按 stepType/工具名分组。 */
export type CostBucket = {
  group: string
  costUSD: number
  count: number
}

export interface Interface {
  readonly record: (input: RecordInput) => Effect.Effect<void>
  /** D2 归因查询：按会话读取全部决策轨迹（时间升序）。 */
  readonly listBySession: (sessionID: string) => Effect.Effect<TraceRow[]>
  /** D2 成本归因：按会话聚合每类步骤/工具的成本与次数（成本降序）。 */
  readonly costBySession: (sessionID: string) => Effect.Effect<CostBucket[]>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/v2/DecisionTrace") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service

    const record = Effect.fn("DecisionTrace.record")(function* (input: RecordInput) {
      const { sessionID, stepType, traceID, spanID, messageID, toolName, costUSD, tokensInput, tokensOutput, tokensReasoning, tokensCacheRead, tokensCacheWrite } = input
      yield* db
        .run(sql`INSERT INTO \`decision_trace\` (
          \`id\`, \`session_id\`, \`step_type\`, \`trace_id\`, \`span_id\`,
          \`message_id\`, \`tool_name\`, \`cost_usd\`,
          \`tokens_input\`, \`tokens_output\`, \`tokens_reasoning\`,
          \`tokens_cache_read\`, \`tokens_cache_write\`, \`time_created\`
        ) VALUES (
          ${`dt_${Date.now()}_${Math.random().toString(36).slice(2)}`},
          ${sessionID ?? null},
          ${stepType},
          ${traceID},
          ${spanID},
          ${messageID ?? null},
          ${toolName ?? null},
          ${costUSD},
          ${tokensInput},
          ${tokensOutput},
          ${tokensReasoning},
          ${tokensCacheRead},
          ${tokensCacheWrite},
          ${Date.now()}
        )`)
        .pipe(Effect.orDie)
    })

    const listBySession = Effect.fn("DecisionTrace.listBySession")(function* (sessionID: string) {
      // 用 SQLite JSON 聚合单行返回，避免依赖驱动的多行查询 API
      const row = (yield* db
        .get<{ payload: string }>(sql`
          SELECT COALESCE(json_group_array(json_object(
            'stepType', step_type,
            'toolName', tool_name,
            'costUSD', cost_usd,
            'tokensInput', tokens_input,
            'tokensOutput', tokens_output,
            'timeCreated', time_created
          )), '[]') AS payload
          FROM (
            SELECT step_type, tool_name, cost_usd, tokens_input, tokens_output, time_created
            FROM \`decision_trace\`
            WHERE session_id = ${sessionID}
            ORDER BY time_created ASC
          )`)
        .pipe(Effect.orDie)) as { payload: string } | undefined
      const rows = parseJsonPayload<{
        stepType: TraceRow["stepType"]
        toolName: string | null
        costUSD: number
        tokensInput: number
        tokensOutput: number
        timeCreated: number
      }>(row?.payload)
      return rows.map((item) => ({
        stepType: item.stepType,
        ...(item.toolName ? { toolName: item.toolName } : {}),
        costUSD: Number(item.costUSD ?? 0),
        tokensInput: Number(item.tokensInput ?? 0),
        tokensOutput: Number(item.tokensOutput ?? 0),
        timeCreated: Number(item.timeCreated ?? 0),
      }))
    })

    const costBySession = Effect.fn("DecisionTrace.costBySession")(function* (sessionID: string) {
      const row = (yield* db
        .get<{ payload: string }>(sql`
          SELECT COALESCE(json_group_array(json_object(
            'group', grp, 'costUSD', total, 'count', cnt
          )), '[]') AS payload
          FROM (
            SELECT COALESCE(tool_name, step_type) AS grp,
                   SUM(cost_usd) AS total,
                   COUNT(*) AS cnt
            FROM \`decision_trace\`
            WHERE session_id = ${sessionID}
            GROUP BY COALESCE(tool_name, step_type)
            ORDER BY total DESC
          )`)
        .pipe(Effect.orDie)) as { payload: string } | undefined
      const buckets = parseJsonPayload<{
        group: string
        costUSD: number
        count: number
      }>(row?.payload)
      return buckets.map((item) => ({
        group: String(item.group ?? ""),
        costUSD: Number(item.costUSD ?? 0),
        count: Number(item.count ?? 0),
      }))
    })

    return Service.of({ record, listBySession, costBySession })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
