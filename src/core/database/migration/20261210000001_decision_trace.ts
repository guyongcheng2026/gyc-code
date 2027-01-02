import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"
import {
  DECISION_TRACE_INDEXES,
  DECISION_TRACE_TABLE_STATEMENT,
} from "../../session/decision-trace-table"

/**
 * 2026-12-10 —— E3：新增 decision_trace 表，记录端到端决策轨迹。
 *
 * 起因：Claude Code 能够回溯每一步的模型推理、工具调用与权限决策及其
 * 关联成本。gyccode 此前仅在 OTLP span 中记录，进程重启后轨迹丢失，
 * 无法做成本归因与决策审计。补上这张表后，每一步轨迹可落库持久化。
 *
 * 追加式写入，永不 UPDATE/DELETE。
 */
export default {
  id: "20261210000001_decision_trace",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(sql.raw(DECISION_TRACE_TABLE_STATEMENT))
      for (const index of DECISION_TRACE_INDEXES) yield* tx.run(sql.raw(index))
    })
  },
} satisfies DatabaseMigration.Migration
