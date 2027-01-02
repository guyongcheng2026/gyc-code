import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

/**
 * 2026-12-10 —— C1：为 permission 规则表新增 `permission` 工具名列。
 *
 * 起因：此前 permission 规则只有 {projectID, action, resource}，无法表达
 * 「按工具+路径」的细粒度规则（如只对 `edit` 工具的 `src/secret/**` 放行）。
 * Claude Code 的权限规则目录支持按工具+路径细粒度管控，补上该列后
 * gyccode 才能持久化并裁决此类规则。
 *
 * 列允许 NULL，兼容已有数据；application 层按 `permission` 匹配时，NULL
 * 表示「匹配所有工具」（向后兼容）。
 */
export default {
  id: "20261210000000_permission_rule_permission_column",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(
        sql.raw(`ALTER TABLE permission ADD COLUMN permission TEXT`),
      )
    })
  },
} satisfies DatabaseMigration.Migration
