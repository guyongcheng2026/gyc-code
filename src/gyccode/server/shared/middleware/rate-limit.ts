import { TooManyRequestsError } from "@gyccode/protocol/errors"
import { RateLimit } from "@gyccode/protocol/middleware/rate-limit"
import { Effect, Layer, Option, Redacted } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
// 与 httpapi 授权层（@/server/routes/instance/httpapi/server.ts）同源，
// 消除双 ServerAuth 实例漂移（src/server/auth.ts 与 @/server/auth 两处定义）
import { ServerAuth } from "@/server/auth"

// ── 令牌桶参数 ──────────────────────────────────────────────
// 容量 240 突发 + 每秒 2 枚补充（≈120 req/分钟稳态）。
// 按请求方维度分桶：Basic 用户名，未认证请求记为 anonymous。
// 注意：未配置 ServerAuth 时所有请求都是 anonymous 单桶（全局 2 req/s 稳态），
// 该场景仅适用于本机单人使用；多人共享部署必须配置鉴权，否则会互相挤兑。
const CAPACITY = 240
// 新 key 以小额度起步（之后按补充速率恢复至 CAPACITY）：合法新用户首秒 8 个
// 请求足够完成握手+首屏；攻击者轮换随机 Basic 用户名时每个新身份只有 8 枚，
// 无法再借"新桶即满桶"（CAPACITY 起步）绕过限流。
const NEW_KEY_TOKENS = 8
const REFILL_PER_SECOND = 2
// 防内存无界：桶数超过上限时按 LRU 淘汰最久未活跃的桶。
// 禁止整体 clear()——那会把所有真实用户的令牌恢复满桶，攻击者用随机
// Basic 用户名即可触发，等于一键绕过限流并 DoS 合法用户。
const MAX_BUCKETS = 10_000

interface Bucket {
  tokens: number
  lastRefill: number
}

const buckets = new Map<string, Bucket>()

/** 桶参数导出供测试断言（生产代码不读这些常量）。 */
export const RATE_LIMIT_PARAMS = {
  CAPACITY,
  NEW_KEY_TOKENS,
  REFILL_PER_SECOND,
  MAX_BUCKETS,
} as const

/** 仅测试用：清空所有桶，避免用例间互相污染。 */
export const __resetBucketsForTest = () => buckets.clear()

/** 仅测试用：读取当前桶数量。 */
export const __bucketCountForTest = () => buckets.size

export function take(key: string, authenticated: boolean): boolean {
  const now = Date.now()
  if (buckets.size >= MAX_BUCKETS) {
    // Map 迭代按插入序，首个即最久未触碰的桶（每次 take 都会 set 刷新位置）。
    const oldest = buckets.keys().next().value
    if (oldest !== undefined) buckets.delete(oldest)
  }
  // 已认证（持有正确密码）的请求方按满桶起步：合法客户端启动时是并发洪峰
  // （TUI init/SSE/握手 10+ 请求同时发出），NEW_KEY_TOKENS 起步额度会被打死；
  // 攻击者没有正确密码，永远进不了认证桶。
  const bucket = buckets.get(key) ?? {
    tokens: authenticated ? CAPACITY : NEW_KEY_TOKENS,
    lastRefill: now,
  }
  const elapsedSeconds = (now - bucket.lastRefill) / 1000
  bucket.tokens = Math.min(CAPACITY, bucket.tokens + elapsedSeconds * REFILL_PER_SECOND)
  bucket.lastRefill = now
  const allowed = bucket.tokens >= 1
  if (allowed) bucket.tokens -= 1
  // Map.set 对已存在 key 不会改变插入顺序，先 delete 再 set 才能把活跃桶
  // 移到尾部，维持"插入序 = 活跃度序"的 LRU 语义。
  buckets.delete(key)
  buckets.set(key, bucket)
  return allowed
}

/** 判断 socket 远端地址是否为本机 loopback（127.0.0.0/8、::1 及其 IPv4 映射）。 */
export function isLoopbackAddress(address: string): boolean {
  const value = address.trim().toLowerCase()
  if (value === "::1" || value === "0:0:0:0:0:0:0:1") return true
  if (value.startsWith("::ffff:")) return isLoopbackAddress(value.slice(7))
  const parts = value.split(".")
  if (parts.length !== 4 || parts[0] !== "127") return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

export function credentialsFromRequest(request: HttpServerRequest.HttpServerRequest): { username: string; password: string } {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(request.headers.authorization ?? "")
  if (!match) return { username: "anonymous", password: "" }
  try {
    const decoded = Buffer.from(match[1]!, "base64").toString("utf8")
    const separator = decoded.indexOf(":")
    if (separator === -1) return { username: "anonymous", password: "" }
    return { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) }
  } catch {
    return { username: "anonymous", password: "" }
  }
}

export const rateLimitLayer = Layer.effect(
  RateLimit,
  Effect.gen(function* () {
    const authConfig = yield* ServerAuth.Config
    // 始终启用基线限流，防止机器速度自动化探测（ARTEX 类攻击者）。
    // 未配置密码时所有请求共享 anonymous 桶；配置后按认证身份分桶。
    return RateLimit.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        // 本机嵌入式 TUI（无密码 + loopback 连接）使用独立桶而非完全豁免：
        // TUI 启动并发握手/首屏请求会瞬间超过 anonymous 新桶的 8 枚额度，
        // 触发 429「请求过于频繁，请稍后重试」，表现为「发送提示词失败」甚至
        // 主进程崩溃降级。故给 loopback 满桶起步（CAPACITY=240 突发）但仍受
        // 补充速率约束，防止本机进程或端口转发洪水无限请求。
        // 必须按远端地址判定 loopback，不能只看 Host 头——远程连接伪造
        // Host: localhost 仍须受限流约束。
        const localSingleUser =
          !ServerAuth.required(authConfig) &&
          Option.match(request.remoteAddress, {
            onNone: () => false,
            onSome: isLoopbackAddress,
          })
        // WebSocket（PTY 长连接）建立后不逐帧计费，但握手请求本身与普通请求
        // 一样消耗 1 枚令牌——完全豁免会让伪造 Upgrade 头的握手洪水零成本
        // 绕过令牌桶。升级握手的特征判定统一在 authorization.ts 的
        // isWebSocketUpgrade（upgrade 头 + connection 头 + GET 方法），避免两处判定漂移。
        const credentials = credentialsFromRequest(request)
        const authenticated = ServerAuth.authorized(
          { username: credentials.username, password: Redacted.make(credentials.password) },
          authConfig,
        )
        // 认证桶 key 与匿名桶隔离：认证用户即使与攻击者同用户名也不共享额度
        const key = localSingleUser ? "loopback" : authenticated ? `authed:${credentials.username}` : credentials.username
        if (take(key, localSingleUser || authenticated)) return yield* effect
        // 用户名来自不可信 Basic 头：去空白 + 截断，防日志行注入与日志洪水
        const safeRequester = localSingleUser ? "loopback" : credentials.username.replace(/\s+/g, "_").slice(0, 64)
        yield* Effect.logWarning("rate limit exceeded", { requester: safeRequester })
        yield* HttpEffect.appendPreResponseHandler((_request, response) =>
          Effect.succeed(HttpServerResponse.setHeader(response, "retry-after", "5")),
        )
        return yield* new TooManyRequestsError({
          message: "请求过于频繁，请稍后重试",
          retryAfterSeconds: 5,
        })
      }),
    )
  }),
).pipe(Layer.provide(ServerAuth.Config.layer))
