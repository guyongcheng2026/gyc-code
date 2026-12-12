// gyc audit：审计链校验与归档——等保 8.1.4.3 c/d 的**执行入口**。
//
// 此前 auditRetentionCutoff / ERROR_AUDIT_PRUNE_STATEMENT 只有定义、无调用方，
// 「留存 180 天 + 先归档后清理」永远不生效。这里把它变成可运维执行的命令。
import { EOL } from "os"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import fs from "node:fs/promises"
import path from "node:path"
import { Database } from "@gyccode/core/database/database"
import { Global } from "@gyccode/core/global"
import { AUDIT_CHAIN_SEED, AUDIT_RETENTION_MS, auditEntryHash } from "@gyccode/core/observability/error-audit"
import { buildAuditArchiveJsonl } from "@gyccode/core/observability/error-audit-table"
import { parseJsonPayload } from "@gyccode/core/session/json-payload"
import { effectCmd } from "../effect-cmd"

type AuditRow = {
  id: string
  scope: string
  message: string
  level: string
  timeCreated: number
  prevHash: string
  entryHash: string
}

// 分窗校验：每批 BATCH 行，prev 哈希跨批延续——避免大审计表一次性载入内存
const VERIFY_BATCH = 5000
const verifyBatch = (afterTime: number, afterId: string) => sql`
  SELECT COALESCE(json_group_array(json_object(
    'id', id, 'scope', scope, 'message', message, 'level', level,
    'timeCreated', time_created, 'prevHash', prev_hash, 'entryHash', entry_hash
  )), '[]') AS payload
  FROM (SELECT * FROM \`error_audit\`
        WHERE (time_created, id) > (${afterTime}, ${afterId})
        ORDER BY time_created ASC, id ASC
        LIMIT ${VERIFY_BATCH})
`

const archiveQuery = (cutoff: number, limit: number) => sql`
  SELECT COALESCE(json_group_array(json_object(
    'id', id, 'scope', scope, 'message', message, 'level', level,
    'timeCreated', time_created, 'prevHash', prev_hash, 'entryHash', entry_hash
  )), '[]') AS payload
  FROM (
    SELECT * FROM \`error_audit\`
    WHERE time_created < ${cutoff}
    ORDER BY time_created ASC, id ASC
    LIMIT ${limit}
  )
`

export const AuditCommand = effectCmd({
  command: "audit <action>",
  describe: "审计链校验与归档：audit verify（校验哈希链）| audit archive（超期归档并清理）",
  builder: (yargs) =>
    yargs
      .positional("action", { describe: "verify 或 archive", type: "string", demandOption: true })
      .option("limit", { describe: "单次归档条数上限（默认 5000）", type: "number", default: 5000 }),

  handler: Effect.fn("Cli.audit")(function* (raw) {
    const args = raw as { action?: string; limit?: number }
    const action = String(args.action ?? "").trim()
    if (action !== "verify" && action !== "archive") {
      process.stderr.write("用法：gyc audit <verify|archive> [--limit N]" + EOL)
      process.exitCode = 1
      return
    }
    const { db } = yield* Database.Service

    if (action === "verify") {
      // 分窗循环：每批 VERIFY_BATCH 行，prev 哈希跨批延续，内存占用恒定
      let cursorTime = 0
      let cursorId = ""
      let prev = AUDIT_CHAIN_SEED
      let legacy = 0
      let verified = 0
      let position = 0
      for (;;) {
        const row = (yield* db
          .get<{ payload: string }>(verifyBatch(cursorTime, cursorId))
          .pipe(Effect.orDie)) as { payload: string } | undefined
        const rows = parseJsonPayload<AuditRow>(row?.payload)
        if (rows.length === 0) break
        for (let i = 0; i < rows.length; i += 1) {
          const item = rows[i]!
          // 链启用前写入的历史行（entry_hash 为空）不参与校验，仅计数：
          // 否则升级后第一次校验会把全部旧记录误报为「被篡改」。
          if (!item.entryHash) {
            legacy += 1
            position += 1
            continue
          }
          const expected = auditEntryHash({
            prevHash: prev,
            id: item.id,
            scope: item.scope,
            message: item.message,
            level: item.level,
            timeCreated: Number(item.timeCreated),
          })
          if (item.prevHash !== prev || item.entryHash !== expected) {
            process.stderr.write(
              `审计链断裂：第 ${position + 1} 条（id=${item.id}）与预期摘要不符，记录可能被篡改或被删除。` + EOL,
            )
            process.exitCode = 2
            return
          }
          prev = item.entryHash
          verified += 1
          position += 1
          cursorTime = Number(item.timeCreated)
          cursorId = item.id
        }
        if (rows.length < VERIFY_BATCH) break
      }
      process.stdout.write(
        `审计链完整：${verified} 条记录逐条校验通过` +
          (legacy > 0 ? `（另有 ${legacy} 条为哈希链启用前写入，无法校验）` : "") +
          "。" +
          EOL,
      )
      return
    }

    // archive：超过留存期的记录先导出 JSONL，再删除（留存期内绝不删除）
    const cutoff = Date.now() - AUDIT_RETENTION_MS
    const limit = Math.max(1, Math.min(100_000, Math.floor(Number(args.limit ?? 5000))))
    const row = (yield* db.get<{ payload: string }>(archiveQuery(cutoff, limit)).pipe(Effect.orDie)) as
      | { payload: string }
      | undefined
    const rows = parseJsonPayload<AuditRow>(row?.payload)
    if (rows.length === 0) {
      process.stdout.write(`无超过留存期（${Math.round(AUDIT_RETENTION_MS / 86_400_000)} 天）的审计记录。` + EOL)
      return
    }
    const dir = path.join(Global.Path.data, "audit")
    yield* Effect.promise(() => fs.mkdir(dir, { recursive: true }))
    const file = path.join(dir, `archive-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`)
    yield* Effect.promise(() =>
      fs.writeFile(file, buildAuditArchiveJsonl(rows as unknown as Record<string, unknown>[]), "utf8"),
    )
    yield* db.run(sql`DELETE FROM \`error_audit\` WHERE time_created < ${cutoff}`).pipe(Effect.orDie)
    process.stdout.write(`已归档 ${rows.length} 条至 ${file}，并清理超期记录。` + EOL)
  }),
})
