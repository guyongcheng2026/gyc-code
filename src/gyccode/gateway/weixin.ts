// gyc 消息网关：微信 iLink bot 协议实现（MVP）
// 协议要点逆向自 hermes v0.20.5 gateway/platforms/weixin.py 并经本机实测验证：
// - base: https://ilinkai.weixin.qq.com，Bearer token 认证
// - 发送必须携带 context_token（用户向 bot 发消息后由服务端下发），过期报 ret=-2 "prepare failed"
// - 收信走 getupdates 长轮询，游标 get_updates_buf 断点续传；消息顶层 context_token 即新凭证
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import type { GatewayAdapter, GatewayMessage, GatewaySendResult } from "./adapter"
import { logError, logWarn } from "@core/observability/log-error"
import { protectSecret, unprotectSecret, DPAPI_PREFIX, FALLBACK_PREFIX } from "@core/util/dpapi"
import { classifyIlinkResponse, GatewayError, GatewayErrorKind } from "./errors"

const ILINK_BASE_URL = "https://ilinkai.weixin.qq.com"
const CHANNEL_VERSION = "2.2.0"
const CLIENT_VERSION = String((2 << 16) | (2 << 8) | 0)
const ENDPOINT_SEND = "ilink/bot/sendmessage"
const ENDPOINT_POLL = "ilink/bot/getupdates"
const LONG_POLL_TIMEOUT_MS = 35_000
const SEND_TIMEOUT_MS = 15_000
const MAX_MESSAGE_LENGTH = 2000
const MSG_TYPE_BOT = 2
const MSG_STATE_FINISH = 2
const ITEM_TEXT = 1
const SEND_MIN_INTERVAL_MS = 250
const SEND_RATE_LIMIT_MAX_RETRIES = 2
const SEND_RATE_LIMIT_BACKOFF_MS = 1500

const sendGate: Map<string, Promise<void>> = new Map()

const acquireSendSlot = async (accountId: string): Promise<() => void> => {
  const previous = sendGate.get(accountId) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  // 链尾 Promise 必须留成变量：释放时用它比对才能删掉条目，
  // 否则 sendGate 条目永不出清、Promise 链随每次发送无限延长
  const queued = previous
    .then(() => new Promise<void>((resolve) => setTimeout(resolve, SEND_MIN_INTERVAL_MS)))
    .then(() => {
      release()
    })
  sendGate.set(accountId, queued)
  await previous
  return () => {
    release()
    if (sendGate.get(accountId) === queued) sendGate.delete(accountId)
  }
}

export const WEIXIN_DATA_DIR = join(homedir(), ".gyc", "data", "weixin")

/** 微信网关注册凭据：从 ~/.gyc/.env 或环境变量解析。 */
export interface WeixinConfig {
  token: string
  accountId: string
  baseUrl: string
  homeChannel?: string
}

interface IlinkBaseResponse {
  ret?: number
  errcode?: number
  errmsg?: string
}

interface IlinkSendResponse extends IlinkBaseResponse {
  message_id?: string
}

interface IlinkPollResponse extends IlinkBaseResponse {
  get_updates_buf?: string
  msgs?: Array<IlinkMessage>
}

interface IlinkMessage {
  from_user_id?: string
  sender_id?: string
  context_token?: string
  item_list?: Array<IlinkItem>
}

interface IlinkItem {
  type?: number
  text_item?: { text?: string }
}

interface IlinkSendRequest {
  msg: {
    from_user_id: string
    to_user_id: string
    client_id: string
    message_type: number
    message_state: number
    item_list: Array<{ type: number; text_item: { text: string } }>
    context_token?: string
  }
  base_info: { channel_version: string }
}

const configError = () =>
  new GatewayError("config", "微信网关未配置：缺少 GYC_WEIXIN_TOKEN 或 GYC_WEIXIN_ACCOUNT_ID")

/** 读取 ~/.gyc/.env 文件本体；文件缺失时返回空表，交由调用方回落纯环境变量。 */
function loadEnvFile(): Record<string, string> {
  const fileEnv: Record<string, string> = {}
  try {
    for (const line of readFileSync(join(homedir(), ".gyc", ".env"), "utf-8").split(/\r?\n/)) {
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line)
      const key = match?.[1]
      const value = match?.[2]
      // 捕获组缺失视为非配置行，直接跳过（不编造键值）
      if (key === undefined || value === undefined) continue
      fileEnv[key] = value.trim()
    }
  } catch {
    // 文件缺失时回落纯环境变量
  }
  return fileEnv
}

/**
 * 单键读取网关配置：~/.gyc/.env 优先于进程环境。
 * 根因防护：宿主 harness 会向子进程注入陈旧的环境快照（曾致新凭据被旧值遮蔽、
 * 守护持续 -14 session timeout），故文件优先级必须高于继承环境。
 * fileEnv 仅供单测注入以验证优先级，生产路径缺省即现场读盘。
 */
export function readWeixinEnv(key: string, fileEnv: Record<string, string> = loadEnvFile()): string {
  return fileEnv[key] ?? process.env[key] ?? ""
}

/** 解析凭证与通道配置：一次读盘供全部键复用；缺 token / accountId 直接抛配置错误。 */
export function resolveWeixinConfig(): WeixinConfig {
  const fileEnv = loadEnvFile()
  const pick = (key: string) => readWeixinEnv(key, fileEnv)
  const token = pick("GYC_WEIXIN_TOKEN")
  const accountId = pick("GYC_WEIXIN_ACCOUNT_ID")
  if (!token || !accountId) throw configError()
  return {
    token,
    accountId,
    baseUrl: (pick("GYC_WEIXIN_BASE_URL") || ILINK_BASE_URL).replace(/\/+$/, ""),
    homeChannel: pick("GYC_WEIXIN_HOME_CHANNEL") || undefined,
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function readJson<T>(file: string): Promise<T | undefined> {
  const raw = await readFile(join(WEIXIN_DATA_DIR, file), "utf-8").catch((cause) => {
  logWarn("gateway.weixin", `读取凭证文件失败：${file}`, { cause: String(cause) })
  return undefined
})
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as T
  } catch {
    // 半写/损坏的状态文件（进程被杀、断电）不应炸掉 poll 协程
    return undefined
  }
}

/** 审查修复 P2-5：context_token 属于回复凭证，落盘前经 DPAPI/兜底加密。 */
async function readEncryptedJson<T>(file: string): Promise<T | undefined> {
  const raw = await readFile(join(WEIXIN_DATA_DIR, file), "utf-8").catch((cause) => {
  logWarn("gateway.weixin", `读取凭证文件失败：${file}`, { cause: String(cause) })
  return undefined
})
  if (!raw) return undefined
  try {
    const plain =
      raw.startsWith(DPAPI_PREFIX) || raw.startsWith(FALLBACK_PREFIX) ? unprotectSecret(raw) : raw
    return JSON.parse(plain) as T
  } catch {
    return undefined
  }
}

async function writeEncryptedJson(file: string, data: unknown): Promise<void> {
  await mkdir(WEIXIN_DATA_DIR, { recursive: true })
  const target = join(WEIXIN_DATA_DIR, file)
  const tmp = `${target}.tmp`
  await writeFile(tmp, protectSecret(JSON.stringify(data)), "utf-8")
  await rename(tmp, target)
}

async function writeJson(file: string, data: unknown): Promise<void> {
  await mkdir(WEIXIN_DATA_DIR, { recursive: true })
  const target = join(WEIXIN_DATA_DIR, file)
  const tmp = `${target}.tmp`
  await writeFile(tmp, JSON.stringify(data, null, 2), "utf-8")
  await rename(tmp, target)
}

function randomUin(): string {
  const value = new Uint32Array(1)
  crypto.getRandomValues(value)
  return Buffer.from(String(value[0]).padStart(10, "0")).toString("base64")
}

function buildHeaders(token: string, body: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "Content-Length": String(Buffer.byteLength(body, "utf-8")),
    "X-WECHAT-UIN": randomUin(),
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": CLIENT_VERSION,
    Authorization: `Bearer ${token}`,
  }
}

async function apiPost(config: WeixinConfig, endpoint: string, payload: unknown, timeoutMs: number): Promise<IlinkBaseResponse> {
  const body = JSON.stringify({ ...(payload as object), base_info: { channel_version: CHANNEL_VERSION } })
  const response = await fetch(`${config.baseUrl}/${endpoint}`, {
    method: "POST",
    headers: buildHeaders(config.token, body),
    body,
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((cause: unknown) => {
    throw new GatewayError("network", `请求 ${endpoint} 失败: ${String(cause)}`)
  })
  const raw = await response.text()
  if (!response.ok) throw new GatewayError("network", `${endpoint} HTTP ${response.status}: ${raw.slice(0, 200)}`)
  try {
    return JSON.parse(raw) as IlinkBaseResponse
  } catch {
    // 200 但非 JSON（网关降级/代理错误页）：必须转成 GatewayError，
    // 否则调用方的 `instanceof GatewayError` 判定会把解析异常当作成功响应
    throw new GatewayError("network", `${endpoint} 返回非 JSON 响应: ${raw.slice(0, 200)}`)
  }
}

/** 按 hermes 实证语义切分超长文本（微信单条上限 2000 字符）。 */
export function splitWeixinText(text: string, limit = MAX_MESSAGE_LENGTH): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    chunks.push(rest.slice(0, limit))
    rest = rest.slice(limit)
  }
  if (rest) chunks.push(rest)
  return chunks
}

/** 心跳与陈旧进程检测：同一 bot token 不应被两个进程并发使用（hermes 孤儿网关教训）。 */
export async function recordHeartbeat(): Promise<string | null> {
  const previous = await readJson<{ pid: number; ts: number }>("heartbeat.json")
  const stale = previous && previous.pid !== process.pid && isPidAlive(previous.pid) ? `PID ${previous.pid}` : null
  await writeJson("heartbeat.json", { pid: process.pid, ts: Date.now() })
  return stale
}

/** 进程探活：ESRCH=进程已不存在；EPERM=进程存在但无权限发信号，视为存活。 */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    // 注释与实现对齐：仅 EPERM 视为存活；ESRCH/EINVAL 等一律视为已退出。
    // 若一律 false，双守护（陈旧锁恢复、旧进程检测）会把活着的守护误判为死，
    // 导致重复启动与锁误清。
    const code = (cause as NodeJS.ErrnoException | undefined)?.code
    return code === "EPERM"
  }
}

export class WeixinAdapter implements GatewayAdapter {
  readonly platform = "weixin"
  private config?: WeixinConfig
  private running = false

  async connect(): Promise<void> {
    this.config = resolveWeixinConfig()
    // 轻量连通性校验交给首次收发；此处仅确保数据目录就绪。
    await mkdir(WEIXIN_DATA_DIR, { recursive: true }).catch((cause) => {
      logWarn("gateway.weixin", `创建数据目录失败：${WEIXIN_DATA_DIR}`, { cause: String(cause) })
    })
  }

  /** 读取指定会话的回复凭证。 */
  private async contextToken(chatId: string): Promise<string | undefined> {
    const store = await readEncryptedJson<Record<string, string>>("context-tokens.json")
    return store?.[chatId]
  }

  /** 持久化回复凭证（收到对端消息或发送成功后调用）。 */
  private async saveContextToken(chatId: string, token: string): Promise<void> {
    const store = (await readEncryptedJson<Record<string, string>>("context-tokens.json")) ?? {}
    store[chatId] = token
    await writeEncryptedJson("context-tokens.json", store)
  }

  async sendText(chatId: string, text: string): Promise<GatewaySendResult> {
    if (!this.config) return { ok: false, error: "适配器未连接", kind: "unknown" }
    const config = this.config
    const release = await acquireSendSlot(config.accountId)
    try {
      let lastError: GatewayError | undefined
      let lastMessageId = ""
      for (const chunk of splitWeixinText(text)) {
        const message: IlinkSendRequest = {
          msg: {
            from_user_id: "",
            to_user_id: chatId,
            client_id: crypto.randomUUID(),
            message_type: MSG_TYPE_BOT,
            message_state: MSG_STATE_FINISH,
            item_list: [{ type: ITEM_TEXT, text_item: { text: chunk } }],
          },
          base_info: { channel_version: CHANNEL_VERSION },
        }
        const ctxToken = await this.contextToken(chatId)
        if (ctxToken) message.msg.context_token = ctxToken
        let attempt = 0
        let response: GatewayError | IlinkBaseResponse
        for (;;) {
          response = await apiPost(config, ENDPOINT_SEND, message, SEND_TIMEOUT_MS).catch(
            (cause: GatewayError) => cause,
          )
          if (response instanceof GatewayError) {
            lastError = response
            break
          }
          const failure = classifyIlinkResponse(
            response.ret as number | undefined,
            response.errcode as number | undefined,
            String(response.errmsg ?? ""),
          )
          if (!failure) break
          if (failure.kind !== "rate_limited" || attempt >= SEND_RATE_LIMIT_MAX_RETRIES) {
            lastError = failure
            break
          }
          attempt += 1
          await new Promise<void>((r) => setTimeout(r, SEND_RATE_LIMIT_BACKOFF_MS * attempt))
        }
        if (lastError) break
        lastMessageId = String((response as IlinkSendResponse).message_id ?? "")
      }
      if (lastError) return { ok: false, error: lastError.message, kind: lastError.kind }
      const stale = await recordHeartbeat().catch((cause) => {
        logWarn(
          "gateway.weixin",
          `心跳写盘失败，陈旧进程检测跳过：${String(cause)}`,
        )
        return null
      })
      if (stale) logWarn("gateway.weixin", `注意：检测到另一存活进程 ${stale} 亦在使用 bot 凭证，存在消息竞争风险`)
      return { ok: true, messageId: lastMessageId || `gyc-weixin-${Date.now().toString(16)}` }
    } finally {
      release()
    }
  }

  async poll(onMessage: (message: GatewayMessage) => Promise<void>, abort: AbortSignal): Promise<void> {
    if (!this.config) throw new GatewayError("unknown", "配置缺失")
    this.running = true
    const config = this.config
    // 游标按账号归属校验：换号后沿用旧游标会触发服务端 -14 会话超时
    const stored = await readJson<{ accountId?: string; buf?: string }>("sync-buf.json")
    let syncBuf = stored?.accountId === config.accountId ? (stored.buf ?? "") : ""
    while (this.running && !abort.aborted) {
      const response: GatewayError | IlinkPollResponse = await apiPost(config, ENDPOINT_POLL, { get_updates_buf: syncBuf }, LONG_POLL_TIMEOUT_MS + 5_000).catch(
        (cause: GatewayError) => cause,
      )
      if (response instanceof GatewayError) {
        if (abort.aborted) break
        await sleep(2_000)
        continue
      }
      const failure = classifyIlinkResponse(
        response.ret as number | undefined,
        response.errcode as number | undefined,
        String(response.errmsg ?? ""),
      )
      if (failure) {
        // 诊断可见性：原始响应落日志，杜绝静默失败
        logWarn("gateway.weixin", `getupdates 异常响应: ${JSON.stringify(response).slice(0, 300)}`)
        if (failure.kind === "session_expired") throw failure
        await sleep(2_000)
        continue
      }
      const nextBuf = String(response.get_updates_buf ?? "")
      if (nextBuf && nextBuf !== syncBuf) {
        syncBuf = nextBuf
        await writeJson("sync-buf.json", { accountId: config.accountId, buf: syncBuf }).catch((error) =>
          logError("gateway.weixin.persist-sync-buf", error, { accountId: config.accountId }),
        )
      }
      for (const raw of (response.msgs as Array<Record<string, unknown>> | undefined) ?? []) {
        const senderId = String(raw.from_user_id ?? raw.sender_id ?? "")
        const ctxToken = String(raw.context_token ?? "").trim()
        if (senderId && ctxToken)
          await this.saveContextToken(senderId, ctxToken).catch((error) =>
            logError("gateway.weixin.save-context-token", error, {
              accountId: config.accountId,
              senderId,
            }),
          )
        const items = (raw.item_list as Array<Record<string, unknown>> | undefined) ?? []
        const text = items
          .map((item) => String((item.text_item as Record<string, unknown> | undefined)?.text ?? ""))
          .filter(Boolean)
          .join("\n")
        if (!text || !senderId) continue
        try {
          await onMessage({ from: senderId, text, timestamp: Date.now() })
        } catch (cause) {
          // 回调故障只记录不传播：守护的存活高于单条消息的处理成败
          logWarn("gateway.weixin", `onMessage 回调异常: ${String(cause).slice(0, 200)}`)
        }
      }
    }
  }

  async disconnect(): Promise<void> {
    this.running = false
  }
}