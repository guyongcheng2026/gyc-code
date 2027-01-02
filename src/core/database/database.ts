export * as Database from "./database"

import { EffectDrizzleSqlite } from "@gyccode/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "#sqlite"
import { Context, Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { Global } from "../global"
import { Flag } from "../flag/flag"
import { isAbsolute, join } from "path"
import { readFileSync, writeFileSync } from "node:fs"
import os from "os"
import { DatabaseMigration } from "./migration"
import { selectPruneTargetCount } from "./prune-targets"
import { InstallationChannel } from "../installation/version"
import { makeGlobalNode } from "../effect/app-node"

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()
type DatabaseShape = Effect.Success<typeof makeDatabase>
export type { DatabaseShape }

// INCREMENTAL auto-vacuum reclaims freed pages into the freelist on demand
// (incremental_vacuum) instead of letting deleted rows leave permanent holes
// in the db file. It must be enabled before the first table is created to
// apply to new databases; existing databases need a one-time full VACUUM to
// take effect (PRAGMA auto_vacuum returns 0 until then).
const enableIncrementalVacuum = Effect.fn("Database.enableIncrementalVacuum")(function* (db: DatabaseShape) {
  yield* db.run(sql`PRAGMA auto_vacuum = INCREMENTAL`).pipe(
    Effect.catch((e) =>
      Effect.logError("Failed to enable incremental vacuum", { error: e })
    )
  )
  const row = (yield* db.get<{ auto_vacuum: number }>(sql`PRAGMA auto_vacuum`).pipe(
    Effect.catch((e) =>
      Effect.logError("Failed to get auto_vacuum", { error: e })
    )
  )) as { auto_vacuum: number } | undefined
  if (row?.auto_vacuum !== 2) {
    // Existing database: one-time full VACUUM to rebuild with auto-vacuum on.
    yield* db.run(sql`VACUUM`).pipe(
      Effect.catch((e) =>
        Effect.logError("Failed to vacuum", { error: e })
      )
    )
  }
})

// Reclaim freelist pages freed by deletes/updates since the last run. Cheap
// and incremental, so it can run on every startup without blocking reads.
const reclaimFreePages = Effect.fn("Database.reclaimFreePages")(function* (db: DatabaseShape) {
  yield* db.run(sql`PRAGMA incremental_vacuum`).pipe(
    Effect.catch((e) =>
      Effect.logError("Failed to reclaim free pages", { error: e })
    )
  )
})

// Prune raw event rows for sessions that have been inactive beyond the
// retention window. Projection tables (session_message, part, todo, …) retain
// all data, so message history is preserved; only the event-sourcing log is
// trimmed. The event_sequence rows are intentionally kept so workspace sync
// still knows each aggregate's latest seq and does not re-deliver history.
// This bounds the event table size and, combined with incremental_vacuum,
// keeps the database file from growing unboundedly.
//
// Retention is time-based (7 days — the log is only a replay source, the
// projections keep full history) AND size-based: if the event log still
// exceeds EVENT_LOG_MAX_BYTES after time pruning (an actively used install
// never goes idle), events of the least-recently-updated sessions are dropped
// in bulk until under the cap. Measured baseline: 10 days of heavy use ≈ 46MB
// of event rows, so 32MB ≈ one week of active history — enough for resume
// while keeping the whole DB well under 100MB even on always-active machines.
const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000 // 7 days
const EVENT_LOG_MAX_BYTES = 32 * 1024 * 1024 // 32MB hard cap on the event log
export const pruneStaleEvents = Effect.fn("Database.pruneStaleEvents")(function* (
  db: DatabaseShape,
  // capBytes 只为测试可注入；生产路径一律走 EVENT_LOG_MAX_BYTES。
  capBytes = EVENT_LOG_MAX_BYTES,
) {
  const tableExists = yield* db
    .get<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session'`)
    .pipe(
      Effect.catch((e) =>
        Effect.logError("Failed to check session table existence", { error: e })
      )
    )
  if (!tableExists) return
  const cutoff = Date.now() - EVENT_RETENTION_MS
  // event.aggregate_id is the session id; prune event rows only, keeping
  // event_sequence intact to preserve sync seq tracking.
  yield* db
    .run(sql`
      DELETE FROM event
      WHERE aggregate_id IN (
        SELECT id FROM session WHERE time_updated < ${cutoff}
      )
    `)
    .pipe(
      Effect.catch((e) =>
        Effect.logError("Failed to prune stale events by time", { error: e })
      )
    )

  // Size cap: drop the oldest sessions' events in ONE batch, oldest activity
  // first, until the event log is under the cap. Same semantics as time
  // pruning above. 旧实现是 while 循环里一次只删一个会话，且每轮重跑一次
  // SUM(LENGTH(data)) 全表统计：实测单次启动删 79 个会话、耗时 36.7 秒，全部
  // 同步阻塞在 Database layer 构造期（即冷启动路径）。现在先把「要删几个」
  // 一次算清（selectPruneTargetCount），再用带 LIMIT 的单条 DELETE 落地。
  let lastTotal: number | null = null
  while (true) {
    const total = (yield* db.get<{ b: number | null }>(sql`SELECT SUM(LENGTH(data)) AS b FROM event`).pipe(
      Effect.catch((e) =>
        Effect.logError("Failed to get event log size", { error: e }).pipe(
          Effect.andThen(Effect.succeed({ b: null }))
        )
      )
    )) as { b: number | null } | undefined
    const currentTotal = total?.b ?? 0
    const over = currentTotal - capBytes
    if (over <= 0) return
    // 若连续两轮总量未下降，说明 DELETE 无法取得进展，避免无限循环
    if (lastTotal !== null && currentTotal >= lastTotal) {
      yield* Effect.logError("event log pruning stalled: total size not decreasing", {
        currentTotal,
        lastTotal,
        cap: capBytes,
      })
      return
    }
    lastTotal = currentTotal
    const sessions = (yield* db
      .all<{ id: string; bytes: number }>(sql`
        SELECT e.aggregate_id AS id, SUM(LENGTH(e.data)) AS bytes
        FROM event e
        JOIN session s ON s.id = e.aggregate_id
        GROUP BY e.aggregate_id
        ORDER BY MIN(s.time_updated) ASC
        LIMIT 500
      `)
      .pipe(
        Effect.catch((e) =>
          Effect.logError("Failed to group event bytes by session", { error: e })
        )
      )) as { id: string; bytes: number; }[] | undefined
    const limit = selectPruneTargetCount(sessions ?? [], over)
    // 没有可裁剪的会话（全部是孤儿 aggregate_id）：再循环也不会变小，直接退出。
    if (limit === 0) return
    yield* Effect.logWarning("event log over size cap, pruning oldest session events", {
      sessions: limit,
      overBytes: over,
      cap: capBytes,
    })
    // P1 修复：删除全部事件时同时删除序列号，防止孤立序列号导致 sync 从不存在的序列号恢复
    // 两条语句用同一个子查询（都从 event 表派生 victim），所以顺序不可交换：
    // 先删 event_sequence 再删 event。反过来写的话，第二条的子查询会因 event
    // 已清空而匹配不到任何行，序列号一条都删不掉（集成测试守这条）。
    yield* db
      .run(sql`
        DELETE FROM event_sequence WHERE aggregate_id IN (
          SELECT e.aggregate_id FROM event e
          JOIN session s ON s.id = e.aggregate_id
          GROUP BY e.aggregate_id
          ORDER BY MIN(s.time_updated) ASC
          LIMIT ${limit}
        )
      `)
      .pipe(
        Effect.catch((e) =>
          Effect.logError("Failed to delete victim session sequence", { error: e })
        )
      )
    yield* db
      .run(sql`
        DELETE FROM event WHERE aggregate_id IN (
          SELECT e.aggregate_id FROM event e
          JOIN session s ON s.id = e.aggregate_id
          GROUP BY e.aggregate_id
          ORDER BY MIN(s.time_updated) ASC
          LIMIT ${limit}
        )
      `)
      .pipe(
        Effect.catch((e) =>
          Effect.logError("Failed to delete victim session events", { error: e })
        )
      )
  }
})

export interface Interface {
  db: DatabaseShape
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/v2/storage/Database") {}

// 重维护（事件裁剪 + incremental_vacuum + TRUNCATE checkpoint）限频为每日
// 一次：在 100MB+ 的库上每次启动都跑会把数百 ms 的纯写负载（HDD 上更久）
// 加进冷启动路径。小库（<8MB）始终维护，保证新装机器与测试环境的语义
// 不变。标记文件在 data 目录，内容为上次维护的 epoch 毫秒。
const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000
const MAINTENANCE_ALWAYS_UNDER_BYTES = 8 * 1024 * 1024
const maintenanceMarker = () => join(Global.Path.data, ".db-maintain")

const maintenanceDue = Effect.fn("Database.maintenanceDue")(function* (db: DatabaseShape) {
  const size = yield* db
    .get<{ pages: number; page_size: number }>(sql`
      SELECT (SELECT page_count FROM pragma_page_count) AS pages,
             (SELECT page_size FROM pragma_page_size) AS page_size
    `)
    .pipe(
      Effect.catch((e) =>
        Effect.logWarning("Failed to get DB size for maintenanceDue", { error: e }).pipe(
          Effect.andThen(Effect.succeed({ pages: 0, page_size: 0 }))
        )
      )
    )
  if (!size || size.pages * size.page_size < MAINTENANCE_ALWAYS_UNDER_BYTES) return true
  // 用同步 readFileSync 而非 tryPromise：Database layer 会被测试用
  // Effect.runSync 执行，任何异步 Effect 都会让 runSync 崩溃。维护标记
  // 读写在冷启动路径上仅一次，同步 IO 的文件极小，代价可忽略。
  const marker = yield* Effect.sync(() => {
    try {
      return readFileSync(maintenanceMarker(), "utf8")
    } catch {
      return undefined
    }
  })
  const last = marker ? Number.parseInt(marker, 10) : NaN
  if (Number.isFinite(last) && Date.now() - last < MAINTENANCE_INTERVAL_MS) return false
  return true
})

const markMaintenance = () =>
  Effect.sync(() => {
    writeFileSync(maintenanceMarker(), String(Date.now()), "utf8")
  }).pipe(
    // 标记写失败（EACCES / ENOTDIR / 只读数据目录）时不能静默：限频失效意味着
    // 每次启动都会重跑 pruneStaleEvents + reclaimFreePages + wal_checkpoint(TRUNCATE)，
    // 大库上表现为启动期长阻塞与磁盘 I/O 抖动。必须留痕。
    Effect.catchCause((cause) =>
      Effect.logWarning("维护限频标记写入失败：本次维护将在下次启动时重复执行", { cause: cause }),
    ),
  )

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = yield* makeDatabase

    // 等保 8.1.4.8：会话库加密。设置 GYCCODE_DB_KEY 时必须由 SQLCipher 真正生效；
    // 若当前运行时不是 SQLCipher 构建，PRAGMA key 不报错但不加密——此时**拒绝启动**，
    // 避免「配了密钥、库里仍是明文」的合规假象（宁可不可用，不可虚假合规）。
    const dbKey = process.env.GYCCODE_DB_KEY
    if (dbKey) {
      // PRAGMA 不支持绑定参数（`PRAGMA key = ?` 非法），必须以字面量插值；
      // 密钥中的单引号按 SQL 规则双写转义。
      const escapedKey = dbKey.replace(/'/g, "''")
      yield* db.run(sql.raw(`PRAGMA key = '${escapedKey}'`)).pipe(
        Effect.catchCause((cause) =>
          Effect.die(new Error(`数据库密钥应用失败：${cause instanceof Error ? cause.message : String(cause)}`)),
        ),
      )
      const cipher = yield* db
        .get<{ cipher_version: string | null }>(sql`PRAGMA cipher_version`)
        .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
      if (!cipher?.cipher_version) {
        return yield* Effect.die(
          new Error(
            "GYCCODE_DB_KEY 已设置但当前 SQLite 运行时未启用 SQLCipher，数据库无法加密。" +
              "请改用带 SQLCipher 的构建，或移除该变量以明文运行（明文不满足等保三级存储保密性要求）。",
          ),
        )
      }
    }

    yield* db.run(sql.raw("PRAGMA journal_mode = WAL"))
    yield* db.run(sql.raw("PRAGMA synchronous = NORMAL"))
    yield* db.run(sql.raw("PRAGMA busy_timeout = 30000"))
    // 4MB page cache bound to reduce fixed memory footprint on low-RAM machines.
    yield* db.run(sql.raw("PRAGMA cache_size = -4000"))
    yield* db.run(sql.raw("PRAGMA foreign_keys = ON"))
    yield* enableIncrementalVacuum(db)
    yield* DatabaseMigration.apply(db)
    // Prune stale event rows after migrations (tables guaranteed to exist) and
    // before reclaimFreePages so the freed pages are vacuumed in the same pass.
    if (yield* maintenanceDue(db)) {
      yield* pruneStaleEvents(db)
      yield* reclaimFreePages(db)
      yield* db.run(sql.raw("PRAGMA wal_checkpoint(TRUNCATE)"))
      yield* markMaintenance()
    }

    return { db }
  }).pipe(Effect.orDie),
)

export function layerFromPath(filename: string) {
  return layer.pipe(Layer.provide(sqliteLayer({ filename })))
}

export const testLayer = layerFromPath(":memory:")

export function path() {
  let dataDir: string
  try {
    dataDir = Global.Path.data
  } catch {
    dataDir = join(os.homedir(), ".local", "share", "gyccode")
  }
  if (Flag.GYCCODE_DB) {
    if (Flag.GYCCODE_DB === ":memory:" || isAbsolute(Flag.GYCCODE_DB)) return Flag.GYCCODE_DB
    return join(dataDir, Flag.GYCCODE_DB)
  }
  if (
    ["latest", "beta", "prod"].includes(InstallationChannel) ||
    process.env.GYCCODE_DISABLE_CHANNEL_DB === "1" ||
    process.env.GYCCODE_DISABLE_CHANNEL_DB === "true"
  )
    return join(dataDir, "gyccode.db")
  return join(dataDir, `gyccode-${InstallationChannel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`)
}

export const node = makeGlobalNode({ service: Service, layer: layerFromPath(path()), deps: [] })
