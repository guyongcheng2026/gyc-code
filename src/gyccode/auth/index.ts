import { LayerNode } from "@gyccode/core/effect/layer-node"
import path from "path"
import { Effect, Layer, Record, Result, Schema, Context } from "effect"
import { NonNegativeInt } from "@gyccode/core/schema"
import { Global } from "@gyccode/core/global"
import { FSUtil } from "@gyccode/core/fs-util"
import { Credential } from "@gyccode/core/credential"
import { Integration } from "@gyccode/schema/integration"
import { logWarn } from "@core/observability/log-error"
import { protectSecret, unprotectSecret } from "@core/util/dpapi"

export const OAUTH_DUMMY_KEY = "gyccode-oauth-dummy-key"

const file = path.join(Global.Path.data, "auth.json")

const fail = (message: string) => (cause: unknown) => new AuthError({ message, cause })

export class Oauth extends Schema.Class<Oauth>("OAuth")({
  type: Schema.Literal("oauth"),
  refresh: Schema.String,
  access: Schema.String,
  expires: NonNegativeInt,
  accountId: Schema.optional(Schema.String),
  enterpriseUrl: Schema.optional(Schema.String),
  // 等保 8.1.4.1 c：空闲超时（毫秒）与最近活跃时间；缺失时按默认 30 分钟判定
  idleTimeoutMs: Schema.optional(NonNegativeInt),
  lastActiveAt: Schema.optional(NonNegativeInt),
}) {}

/** 等保 8.1.4.1 c：空闲超时判定（默认 30 分钟，可在凭据中覆盖）。 */
export function isOauthIdleExpired(
  oauth: { idleTimeoutMs?: number | undefined; lastActiveAt?: number | undefined },
  now = Date.now(),
): boolean {
  const idle = oauth.idleTimeoutMs ?? 30 * 60 * 1000
  if (idle <= 0) return false
  // 旧凭据没有 lastActiveAt（该字段为空闲超时新增）：视为「链启用前写入」，
  // 首次读取时由 Auth.get 播种活跃时间，绝不能按 last=0 直接判过期——
  // 否则升级后第一次调用就会把全部存量 OAuth 登录静默清除。
  if (oauth.lastActiveAt === undefined) return false
  return now - oauth.lastActiveAt > idle
}

export class Api extends Schema.Class<Api>("ApiAuth")({
  type: Schema.Literal("api"),
  key: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.String)),
}) {}

export class WellKnown extends Schema.Class<WellKnown>("WellKnownAuth")({
  type: Schema.Literal("wellknown"),
  key: Schema.String,
  token: Schema.String,
}) {}

export const Info = Schema.Union([Oauth, Api, WellKnown]).annotate({ discriminator: "type", identifier: "Auth" })
export type Info = Schema.Schema.Type<typeof Info>

export class AuthError extends Schema.TaggedErrorClass<AuthError>()("AuthError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface Interface {
  readonly get: (providerID: string) => Effect.Effect<Info | undefined, AuthError>
  readonly all: () => Effect.Effect<Record<string, Info>, AuthError>
  readonly set: (key: string, info: Info) => Effect.Effect<void, AuthError>
  readonly remove: (key: string) => Effect.Effect<void, AuthError>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/Auth") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fsys = yield* FSUtil.Service
    const credentials = yield* Credential.Service
    const decode = Schema.decodeUnknownOption(Info)

    const all = Effect.fn("Auth.all")(function* () {
      // auth.json 读取失败（文件缺失 / JSON 损坏 / 权限不足）不再完全静默：
      // 记录告警后再按空表降级（首次运行文件不存在属正常路径），
      // 否则上层 set/remove 会以「空数据 + 单条新条目」覆写整文件，其它供应商凭据被无提示清除。
      const raw = (yield* fsys.readJson(file).pipe(
        Effect.tapError((error) => {
          const fsErr = error as { reason?: { cause?: { code?: string } } } | undefined
          // 首次运行 auth.json 不存在属正常路径，已由 orElseSucceed 降级为空表，无需重复刷屏 warn。
          if (fsErr?.reason?.cause?.code === "ENOENT") return Effect.void
          return Effect.sync(() => logWarn("gyccode.auth", "Failed to read auth data", { error }))
        }),
        Effect.orElseSucceed(() => ({})),
      )) as unknown
      // 文件存在但密文不可解时绝不降级空表：set/remove 会以「空表 + 新条目」
      // 覆写整文件，把其它供应商凭据无声清除。返回类型化 AuthError 让调用方
      // 显式处理（与上方 ENOENT 降级为空表的正常首启路径不同）。
      let data: Record<string, unknown>
      try {
        // 密文（dpapi.v1: / fallback.v1:）正常解密；历史明文会被 unprotectSecret
        // 拒绝（拒绝明文回退），走下方 re-login 失败路径重建加密凭据。
        const jsonText = typeof raw === "string" ? unprotectSecret(raw) : JSON.stringify(raw)
        data = JSON.parse(jsonText) as Record<string, unknown>
      } catch (cause) {
        return yield* Effect.fail(fail("credential cipher undecryptable; re-login to restore")(cause))
      }
      const result = Record.filterMap(data, (value) => Result.fromOption(decode(value), () => undefined))
      // 解码失败的条目会被丢掉，而 set/remove 会按这份结果整文件覆写：
      // 先把被丢弃的 key 报出来，避免其它供应商凭据被无声清除。
      const dropped = Object.keys(data).filter((key) => !(key in result))
      if (dropped.length > 0) yield* Effect.sync(() => logWarn("gyccode.auth", "Dropped undecodable auth entries", { keys: dropped }))
      return result
    })

    const get = Effect.fn("Auth.get")(function* (providerID: string) {
      const info = (yield* all())[providerID]
      // 等保 8.1.4.1 c：空闲超时自动退出——超时即视为未登录并清除凭据，
      // 否则该控制项只是「定义了函数但永不生效」。
      if (!info || info.type !== "oauth") return info
      const now = Date.now()
      if (isOauthIdleExpired(info, now)) {
        yield* remove(providerID).pipe(Effect.catchCause(() => Effect.void))
        yield* Effect.sync(() => logWarn("gyccode.auth", "Idle timeout, credentials cleared", { providerID }))
        return undefined
      }
      // 刷新活跃时间：节流 60s，避免每次模型调用都重写 auth.json（含 DPAPI 加密开销）
      if (!info.lastActiveAt || now - info.lastActiveAt > 60_000) {
        yield* set(providerID, new Oauth({ ...info, lastActiveAt: now })).pipe(
          Effect.catchCause(() => Effect.void),
        )
      }
      return info
    })

    const set = Effect.fn("Auth.set")(function* (key: string, info: Info) {
      const norm = key.replace(/\/+$/, "")
      const data = yield* all()
      if (norm !== key) delete data[key]
      delete data[norm + "/"]
      const plaintext = JSON.stringify({ ...data, [norm]: info })
      yield* fsys
        .writeJson(file, protectSecret(plaintext), 0o600)
        .pipe(Effect.mapError(fail("Failed to write auth data")))
      if (info.type === "api") {
        yield* credentials.create({
          integrationID: Integration.ID.make(norm),
          value: Credential.Key.make({
            type: "key",
            key: info.key,
            ...(info.metadata ? { metadata: info.metadata } : {}),
          }),
          label: "default",
        })
      }
    })

    const remove = Effect.fn("Auth.remove")(function* (key: string) {
      const norm = key.replace(/\/+$/, "")
      const data = yield* all()
      delete data[key]
      delete data[norm]
      const plaintext = JSON.stringify(data)
      yield* fsys.writeJson(file, protectSecret(plaintext), 0o600).pipe(Effect.mapError(fail("Failed to write auth data")))
      const stored = yield* credentials.list(Integration.ID.make(norm))
      for (const credential of stored) {
        yield* credentials.remove(credential.id)
      }
    })

    return Service.of({ get, all, set, remove })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [FSUtil.node, Credential.node] })

export * as Auth from "."
