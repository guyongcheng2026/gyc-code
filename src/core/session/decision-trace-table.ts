// decision_trace 建表语句（结构化决策轨迹落库）。
//
// 与 error_audit / cost_ledger / permission_denials 同模式：DDL 单独成文件，
// 供「增量迁移」与「schema.gen.ts」共用同一份字符串，避免两处手写漂移。
//
// 每一条轨迹对应一次模型推理 / 工具调用 / 权限决策，携带 span_id 与 cost_usd，
// 供端到端成本归因与决策回溯。
export const DECISION_TRACE_TABLE_STATEMENT = `CREATE TABLE IF NOT EXISTS \`decision_trace\` (
  \`id\` text PRIMARY KEY,
  \`session_id\` text,
  \`step_type\` text NOT NULL,
  \`trace_id\` text NOT NULL,
  \`span_id\` text NOT NULL,
  \`message_id\` text,
  \`tool_name\` text,
  \`cost_usd\` real DEFAULT 0 NOT NULL,
  \`tokens_input\` integer DEFAULT 0 NOT NULL,
  \`tokens_output\` integer DEFAULT 0 NOT NULL,
  \`tokens_reasoning\` integer DEFAULT 0 NOT NULL,
  \`tokens_cache_read\` integer DEFAULT 0 NOT NULL,
  \`tokens_cache_write\` integer DEFAULT 0 NOT NULL,
  \`time_created\` integer NOT NULL
)`

export const DECISION_TRACE_INDEXES = [
  "CREATE INDEX IF NOT EXISTS `idx_decision_trace_session_time` ON `decision_trace` (`session_id`, `time_created`)",
  "CREATE INDEX IF NOT EXISTS `idx_decision_trace_step_type` ON `decision_trace` (`step_type`, `time_created`)",
]
