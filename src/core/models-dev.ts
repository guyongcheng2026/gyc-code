import path from "path"
import { safeJsonParse } from "./util/safe-json"
import { logWarn } from "./observability/log-error"
import { Cause, Context, Duration, Effect, Layer, Option, Schedule, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { ModelsDev } from "@gyccode/schema/models-dev"
import { Global } from "./global"
import { Flag } from "./flag/flag"
import { Flock } from "./util/flock"
import { Hash } from "./util/hash"
import { FSUtil } from "./fs-util"
import { InstallationChannel, InstallationVersion } from "./installation/version"
import { EventV2 } from "./event"
import { makeGlobalNode } from "./effect/app-node"
import { httpClient } from "./effect/app-node-platform"

export const CatalogModelStatus = Schema.Literals(["alpha", "beta", "deprecated"])
export type CatalogModelStatus = typeof CatalogModelStatus.Type

const InterleavedField = Schema.Union([
  Schema.Literals(["reasoning", "reasoning_content", "reasoning_text"]),
  Schema.String,
])

const USER_AGENT = `gyccode/${InstallationChannel}/${InstallationVersion}/${Flag.GYCCODE_CLIENT}`

/**
 * 把 Effect Cause 压成一行原因。
 *
 * 2026-12-14：这两处原本是 `logError(scope, new Error(...), { cause })`，
 * cause 是整个 Cause 对象，console.error 会把它连同调用栈一起铺满屏幕
 * （现场：TUI 上糊出十几行 `at Object.~effect/Effect/args (...)`）。
 * 而这里的失败是**预期内**的降级路径（网络不可达 → 用磁盘缓存/内置快照），
 * 不值得一条 ERROR + 全栈。压成一行、降到 WARN 才是准确的分级。
 */
const causeBrief = (cause: Cause.Cause<unknown>): string => Cause.pretty(cause).split("\n")[0] ?? "未知原因"

const CostTier = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tier: Schema.Struct({
    type: Schema.Literal("context"),
    size: Schema.Finite,
  }),
})

const Cost = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tiers: Schema.optional(Schema.Array(CostTier)),
  context_over_200k: Schema.optional(
    Schema.Struct({
      input: Schema.Finite,
      output: Schema.Finite,
      cache_read: Schema.optional(Schema.Finite),
      cache_write: Schema.optional(Schema.Finite),
    }),
  ),
})

const ReasoningOption = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("effort"),
    values: Schema.Array(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("toggle"),
  }),
  Schema.Struct({
    type: Schema.Literal("budget_tokens"),
    min: Schema.optional(Schema.Finite),
    max: Schema.optional(Schema.Finite),
  }),
])

export const Model = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  family: Schema.optional(Schema.String),
  release_date: Schema.String,
  attachment: Schema.Boolean,
  reasoning: Schema.Boolean,
  // 上游对 embedding / router 这类非对话模型不标 temperature（实测 azure 的
  // text-embedding-*、model-router 缺该项）。此前写成必填，导致整份内置快照
  // 解码失败——离线启动时 disk → snapshot 兜底直接失效，模型目录整体为空。
  // 该字段当前无消费方，缺省视为不支持调温即可。
  temperature: Schema.optional(Schema.Boolean),
  tool_call: Schema.Boolean,
  reasoning_options: Schema.optional(Schema.Array(ReasoningOption)),
  interleaved: Schema.optional(
    Schema.Union([
      Schema.Boolean,
      InterleavedField,
      Schema.Struct({
        field: InterleavedField,
      }),
    ]),
  ),
  cost: Schema.optional(Cost),
  limit: Schema.Struct({
    context: Schema.Finite,
    input: Schema.optional(Schema.Finite),
    output: Schema.Finite,
  }),
  modalities: Schema.optional(
    Schema.Struct({
      input: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
      output: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
    }),
  ),
  experimental: Schema.optional(
    Schema.Struct({
      modes: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            cost: Schema.optional(Cost),
            provider: Schema.optional(
              Schema.Struct({
                body: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
                headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
  status: Schema.optional(CatalogModelStatus),
  provider: Schema.optional(
    Schema.Struct({ npm: Schema.optional(Schema.String), api: Schema.optional(Schema.String) }),
  ),
})
export type Model = Schema.Schema.Type<typeof Model>

export const Provider = Schema.Struct({
  api: Schema.optional(Schema.String),
  name: Schema.String,
  env: Schema.Array(Schema.String),
  id: Schema.String,
  npm: Schema.optional(Schema.String),
  models: Schema.Record(Schema.String, Model),
})

export type Provider = Schema.Schema.Type<typeof Provider>

export const Event = ModelsDev.Event

declare const GYCCODE_MODELS_DEV: Record<string, Provider> | undefined

export interface Interface {
  readonly get: () => Effect.Effect<Record<string, Provider>>
  readonly refresh: (force?: boolean) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/ModelsDev") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const events = yield* EventV2.Service
    // 原始未包装 client（http 经 filterStatusOk/retryTransient 包装后 304 会被判错，
    // 无法进入条件 GET 的复用缓存分支，见 fetchApi 注释）
    const rawHttp = yield* HttpClient.HttpClient
    const http = HttpClient.filterStatusOk(
      (yield* HttpClient.HttpClient).pipe(
        HttpClient.retryTransient({
          retryOn: "errors-and-responses",
          times: 2,
          schedule: Schedule.exponential(200).pipe(Schedule.jittered),
        }),
      ),
    )

    // 模型目录数据源（公共中立模型清单 JSON，非品牌服务；可 GYCCODE_MODELS_URL 指向自建镜像）
    const source = Flag.GYCCODE_MODELS_URL || "https://models.opencode.ai"
    if (!source.startsWith("https://")) throw new Error(`GYCCODE_MODELS_URL 必须是 https 地址：${source}`)
    const filepath = path.join(
      Global.Path.cache,
      source === "https://models.opencode.ai" ? "models.json" : `models-${Hash.fast(source)}.json`,
    )
    // TTL 5min：对齐 opencode 定价缓存策略，确保价格变动（如模型降价/调价）即时生效，
    // 避免按旧价计费。上游 models.dev 本身已是小时级更新频率，5min 冗余刷新
    // 的成本（~1KB 条件 GET）远低于按旧价多扣费的风险。
    // 超 200K context 分级定价、免费模型策略等高价值信息均来自此数据源。
    // 强制刷新走 `gyc models --refresh`。
    const ttl = Duration.minutes(5)
    // 读/新鲜度/文件锁指向同一个路径：此前读走 GYCCODE_MODELS_PATH、
    // 写却固定落 filepath，导致用户自定义清单永远读不到刷新结果（永远不更新）。
    const readPath = Flag.GYCCODE_MODELS_PATH ?? filepath
    const lockKey = `models-dev:${readPath}`
    // 但写必须回缓存目录，不能回 readPath：设了 GYCCODE_MODELS_PATH 时那份文件是
    // 用户自己维护的源文件（通常还纳管在版本库里），拿上游数据覆盖它等于静默
    // 改写用户配置，且不可逆。因此写回始终落在 filepath 上。
    // 与下方 loadFromDisk 的失败清理同口径：GYCCODE_MODELS_PATH 指向的文件一律不动。
    const writePath = filepath

    const fresh = Effect.fnUntraced(function* () {
      // TTL 按实际写入路径 filepath 判断 mtime：readPath 可能指向用户自管的
      // GYCCODE_MODELS_PATH，而刷新结果始终写 filepath，两者分离时按 readPath
      // 判断会永远判定过期，导致每次调用都回源。
      const stat = yield* fs.stat(filepath).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!stat) return false
      const mtime = (Option.getOrElse(stat.mtime, () => new Date(0)) as Date).getTime()
      return Date.now() - mtime < Duration.toMillis(ttl)
    })

    const etagPath = `${filepath}.etag`
    const fetchApi = Effect.fn("ModelsDev.fetchApi")(function* () {
      const cachedEtag = yield* fs.readFileStringSafe(etagPath)
      let req = HttpClientRequest.get(`${source}/api.json`).pipe(
        HttpClientRequest.setHeader("User-Agent", USER_AGENT),
      )
      if (cachedEtag) {
        req = req.pipe(HttpClientRequest.setHeader("If-None-Match", cachedEtag))
      }
      // 必须用未包装的原始 client：下方 http 经过 filterStatusOk 包装，304 会被判为
      // 错误直接抛异常，永远走不到复用缓存分支，导致每次启动全量回源 8.2MB。
      let res = yield* req.pipe(rawHttp.execute, Effect.timeout("10 seconds"))
      if (res.status === 304) {
        // 服务端未修改，复用 etag 对应的缓存。etag 始终写 filepath（writePath），
        // 而 readPath（GYCCODE_MODELS_PATH）是用户自管文件、不受 etag 保护，
        // 因此 304 复用只读 filepath，避免 ETag 路径与缓存路径错配返回脏数据。
        const cached = yield* fs.readJson(filepath).pipe(Effect.option)
        if (Option.isSome(cached)) return JSON.stringify(cached.value)
        // filepath 缓存缺失但 etag 仍在：etag 已失效，删除并无条件 GET 重取。
        yield* fs.remove(etagPath, { force: true }).pipe(Effect.ignore)
        res = yield* HttpClientRequest.get(`${source}/api.json`).pipe(
          HttpClientRequest.setHeader("User-Agent", USER_AGENT),
          rawHttp.execute,
          Effect.timeout("10 seconds"),
        )
        if (res.status === 304) {
          return yield* Effect.fail(new Error("models.dev returned 304 but the local cache is missing"))
        }
      }
      const text = yield* res.text
      const etag = res.headers["etag"] as string | undefined
      if (etag) {
        yield* fs.writeFileString(etagPath, etag).pipe(Effect.ignore)
      }
      return text
    })

    const readDisk = (p: string) =>
      fs.readJson(p).pipe(
        Effect.catch((error) => {
          if (
            Flag.GYCCODE_MODELS_PATH === undefined &&
            p === filepath &&
            error._tag === "FileSystemError" &&
            error.method === "readJson"
          ) {
            return fs.remove(p, { force: true }).pipe(Effect.ignore, Effect.as(undefined))
          }
          return Effect.succeed(undefined)
        }),
        Effect.map((v) => {
          if (v === null || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length === 0) return undefined
          return v as Record<string, Provider>
        }),
      )
    const loadFromDisk = Effect.gen(function* () {
      let v = yield* readDisk(readPath)
      if (v === undefined && readPath !== filepath) v = yield* readDisk(filepath)
      return v
    })

    const loadSnapshot = Effect.gen(function* () {
      if (typeof GYCCODE_MODELS_DEV !== "undefined") return GYCCODE_MODELS_DEV
      // Dynamic import keeps the 739KB snapshot out of the eager module graph
      // (sync mkdir-level TLA cost is non-trivial for short-lived commands like
      // `gyc --version`). Effect-level laziness preserves the disk → snapshot
      // → fetch fallback chain.
      const mod = yield* Effect.promise(() => import("./models-dev-snapshot"))
      const snapshot = mod.MODELS_DEV_SNAPSHOT as unknown
      const decoded = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(Schema.Record(Schema.String, Provider))(snapshot),
        catch: (cause) => new Error(`models-dev-snapshot 解码失败：${String(cause)}`),
      })
      return decoded
    })

    const fetchAndWrite = Effect.fn("ModelsDev.fetchAndWrite")(function* () {
      const text = yield* fetchApi()
      // 先校验再落盘，避免上游返回空数据/非法 JSON 时污染缓存（下次启动拿到空模型列表）
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (cause) {
        return yield* Effect.fail(new Error(`models.dev 返回非法 JSON，跳过写入缓存: ${String(cause)}`))
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length === 0)
        return yield* Effect.fail(new Error("models.dev 返回空模型清单，跳过写入缓存"))
      const tempfile = `${writePath}.${process.pid}.${Date.now()}.tmp`
      yield* fs.writeWithDirs(tempfile, text).pipe(
        Effect.andThen(fs.rename(tempfile, writePath)),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* fs.remove(tempfile, { force: true }).pipe(Effect.ignore) // 临时文件已由 rename 迁移或主流程已失败，清理失败不影响结果
            return yield* Effect.fail(error)
          }),
        ),
      )
      return text
    })

    const populate = Effect.gen(function* () {
      const fromDisk = yield* loadFromDisk
      if (fromDisk) return fromDisk
      const snapshot = yield* loadSnapshot
      if (snapshot) return snapshot
      if (Flag.GYCCODE_DISABLE_MODELS_FETCH) return {}
      // Flock is cross-process: concurrent gyccode CLIs can race on this cache file.
      const text = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          return yield* fetchAndWrite()
        }),
      ).pipe(
        // 回源失败同样要落失败标记：populate 是「磁盘无缓存且快照缺失」时的唯一路径，
        // 此前只有 refresh 写标记，导致这条路径每次调用都空转 10s 超时 + 2 次重试。
        Effect.tapCause((cause) =>
          Effect.gen(function* () {
            yield* Effect.sync(() =>
              logWarn("core.models-dev", "models.dev 目录拉取失败，本次改用内置快照", {
                reason: causeBrief(cause),
              }),
            )
            yield* fs.writeFileString(failureMarker, String(Date.now())).pipe(Effect.ignore) // 写失败标记是辅助记录，失败不应再抛出覆盖原错误
          })),
        // 网络不可达且无磁盘缓存/快照时，不抛错：返回 null，下方按空记录处理，
        // 避免 get() 抛出未处理的 Effect 错误冒泡到 TUI。
        Effect.catch(() => Effect.succeed(null as unknown as string)),
      )
      if (text == null) return {}
      return (yield* Effect.try({
        try: () => safeJsonParse<Record<string, Provider>>(text, "models 数据解析"),
        catch: (cause) => new Error(`models 数据解析失败：${String(cause)}`),
      })) as Record<string, Provider>
    }).pipe(Effect.withSpan("ModelsDev.populate"))

    const [cachedGet, invalidate] = yield* Effect.cachedInvalidateWithTTL(populate, ttl)

    const get = (): Effect.Effect<Record<string, Provider>> => cachedGet as unknown as Effect.Effect<Record<string, Provider>>

    // 失败退避：网络不可达时每次启动都会空转 10s 超时 + 重试。用失败标记文件
    // 跨进程记录，5 分钟内跳过自动刷新（force=true 的手动刷新不受限）。
    // 从 30min 缩短：网络恢复后模型目录更快回到最新，退避窗口内磁盘缓存/快照仍在兜底。
    const failureMarker = `${filepath}.failed`
    const backoffMs = Duration.toMillis(Duration.minutes(5))
    const recentlyFailed = Effect.fnUntraced(function* () {
      const stat = yield* fs.stat(failureMarker).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!stat) return false
      const mtime = (Option.getOrElse(stat.mtime, () => new Date(0)) as Date).getTime()
      return Date.now() - mtime < backoffMs
    })

    const refresh = Effect.fn("ModelsDev.refresh")(function* (force = false) {
      if (!force && (yield* fresh())) return
      if (!force && (yield* recentlyFailed())) return
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          // Re-check under the lock: another process may have refreshed between
          // our outer check and lock acquisition.
          if (!force && ((yield* fresh()) || (yield* recentlyFailed()))) return
          yield* fetchAndWrite()
          yield* invalidate
          yield* events.publish(Event.Refreshed, {})
          yield* fs.remove(failureMarker, { force: true }).pipe(Effect.ignore) // 刷新成功后删除失败标记，删除失败不影响主流程
        }),
      ).pipe(
        Effect.tapCause((cause) =>
          Effect.gen(function* () {
            yield* Effect.sync(() =>
              logWarn("core.models-dev", "models.dev 目录刷新失败，继续使用磁盘缓存/内置快照", {
                reason: causeBrief(cause),
              }),
            )
            yield* fs.writeFileString(failureMarker, String(Date.now())).pipe(Effect.ignore) // 写失败标记是辅助记录，失败不应再抛出覆盖原错误
          }),
        ),
        Effect.ignore, // populate 失败不再抛出，已在 tapCause 中记录日志
      )
    })

    if (!Flag.GYCCODE_DISABLE_MODELS_FETCH && !process.argv.includes("--get-yargs-completions")) {
      // Schedule.spaced runs the effect once, then waits between completions.
      // 不先延迟的话，缓存超 5min 的冷启动会在进程刚起来就发起 8.2MB 拉取
      // （10s 超时 + 2 次重试），与用户的首个 LLM 请求抢同一个 FetchHttpClient，
      // 直接推高「请求 → 首条回复」延时。先静默 1min 再进入 10min 周期。
      yield* Effect.forkScoped(
        Effect.andThen(Effect.sleep("1 minute"), refresh()).pipe(
          Effect.repeat(Schedule.spaced("10 minutes")),
        Effect.ignore, // 后台定时刷新失败不中断主流程
        ),
      )
    }

    return Service.of({ get, refresh })
  }),
)

export const node = makeGlobalNode({ service: Service, layer: layer, deps: [FSUtil.node, EventV2.node, httpClient] })

export * as ModelsDev from "./models-dev"
