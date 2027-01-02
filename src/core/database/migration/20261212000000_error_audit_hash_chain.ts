import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

/**
 * 等保 8.1.4.3 d：审计记录防篡改——追加哈希链列。
 *
 * 写入时以「上一条 entry_hash + 本条内容」链式计算；任意历史行被 UPDATE/DELETE
 * 都会导致后续链断裂，可被 `gyc audit verify` 检出。
 */
export default {
  id: "20261212000000_error_audit_hash_chain",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(sql.raw(`ALTER TABLE \`error_audit\` ADD COLUMN \`prev_hash\` text NOT NULL DEFAULT ''`))
      yield* tx.run(sql.raw(`ALTER TABLE \`error_audit\` ADD COLUMN \`entry_hash\` text NOT NULL DEFAULT ''`))
      // 链校验按时间顺序全表扫描，补时间索引避免大表退化为全表排序
      yield* tx.run(sql.raw(`CREATE INDEX IF NOT EXISTS \`idx_error_audit_time\` ON \`error_audit\` (\`time_created\`)`))
    })
  },
} satisfies DatabaseMigration.Migration
