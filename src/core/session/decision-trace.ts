// 决策轨迹持久化：把每一步模型推理 / 工具调用 / 权限决策的 span 与成本
// 写入 decision_trace 表，供端到端成本归因与决策回溯。
import { Context, Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "../database/database"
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

export interface Interface {
  readonly record: (input: RecordInput) => Effect.Effect<void>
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

    return Service.of({ record })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
