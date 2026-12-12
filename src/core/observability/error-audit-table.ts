/**
 * error_audit 建表语句（结构化错误落库）。
 *
 * 与 task-table.ts / cost-ledger-table.ts / permission-denial-table.ts 同模式：
 * DDL 单独成文件，供「增量迁移」与「schema.gen.ts」共用同一份字符串，避免两处
 * 手写漂移。
 *
 * 与其它三张表不同，这张表没有 session_id 外键：logError 是进程级兜底入口，
 * 大量调用点在会话之外（CLI 启动、配置加载、插件装载）。因此 session_id 只是
 * 可空列，不做级联约束——错误记录的生命周期应当跟进程走，而不是跟会话走。
 */
export const ERROR_AUDIT_TABLE_STATEMENT = `CREATE TABLE IF NOT EXISTS \`error_audit\` (
  \`id\` text PRIMARY KEY,
  \`session_id\` text,
  \`scope\` text NOT NULL,
  \`message\` text NOT NULL,
  \`level\` text NOT NULL DEFAULT 'error',
  \`fields\` text,
  \`time_created\` integer NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  \`prev_hash\` text NOT NULL DEFAULT '',
  \`entry_hash\` text NOT NULL DEFAULT ''
)`

/**
 * 等保 8.1.4.3 d：审计归档清理语句（仅允许删除超过留存期的记录）。
 * 调用方必须先导出归档文件再执行本语句；占位参数为 auditRetentionCutoff()。
 */
export const ERROR_AUDIT_PRUNE_STATEMENT = "DELETE FROM `error_audit` WHERE time_created < ?"

/** 导出待清理记录为 JSONL 归档（调用方先归档、再执行 PRUNE 语句，保证可追溯）。 */
export function buildAuditArchiveJsonl(rows: readonly Record<string, unknown>[]): string {
  if (rows.length === 0) return ""
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n"
}

export const ERROR_AUDIT_INDEXES = [
  "CREATE INDEX IF NOT EXISTS `idx_error_audit_scope_time` ON `error_audit` (`scope`, `time_created`)",
  "CREATE INDEX IF NOT EXISTS `idx_error_audit_session_time` ON `error_audit` (`session_id`, `time_created`)",
  "CREATE INDEX IF NOT EXISTS `idx_error_audit_level_time` ON `error_audit` (`level`, `time_created`)",
]
