// Apply an `LLMRequest.cache` policy by injecting `CacheHint`s onto the parts
// the policy designates. Runs once at compile time, before the per-protocol
// body builder, so the existing inline-hint lowering path handles the rest.
//
// The default `"auto"` shape places one breakpoint at the last tool definition,
// one at the last system part, and one at the latest user message. This
// matches what production agent harnesses (LangChain's caching middleware,
// kern-ai's 10x cost-reduction playbook) converge on for tool-use loops: the
// latest user message stays put while a single turn explodes into many
// assistant/tool round-trips, so caching at that boundary lets every
// intra-turn API call hit the prefix.
//
// Manual `cache: CacheHint` placements on individual parts are preserved —
// this function only fills gaps the caller left empty.
import { CacheHint, type CachePolicy, type CachePolicyObject } from "./schema/options"
import { LLMRequest, Message, ToolDefinition, type ContentPart } from "./schema/messages"

// tail:2 在最后两条消息上滚动断点：turn 内每轮工具往返把新增尾部写入
// 缓存（写 1.25x），下一轮以 0.1x 读回；配合 tools+system 恰好用满
// Anthropic 4 断点配额（协议层超配额自动丢弃，见 anthropic-messages.ts）。
// ≥2 次往返即净赚；仅 latest-user-message 时 turn 内尾部每轮全价重发。
const AUTO: CachePolicyObject = {
  tools: true,
  system: true,
  messages: { tail: 2 },
}

const NONE: CachePolicyObject = {}

/** 缓存保留档位 → 断点 TTL 秒数（对齐 pi agent 的 promptCache tier 语义）。 */
export const CACHE_RETENTION_TTL_SECONDS = { short: 300, long: 3600 } as const

export type CacheRetention = keyof typeof CACHE_RETENTION_TTL_SECONDS | "none"

/**
 * 解析缓存保留档位：优先 request 显式声明，其次环境变量 GYCCODE_CACHE_RETENTION
 * （与 pi agent 的 PI_CACHE_RETENTION 同构——env 优先于用户意图的档位表达，
 * 因为 provider 侧对「保留多久」的认知来自环境而非单次请求）。
 */
export const resolveCacheRetention = (
  explicit?: CacheRetention | string,
  env: Record<string, string | undefined> = typeof process === "undefined" ? {} : process.env,
): CacheRetention | undefined => {
  const raw = (explicit ?? env.GYCCODE_CACHE_RETENTION ?? "").trim().toLowerCase()
  if (raw === "none" || raw === "short" || raw === "long") return raw
  return undefined
}

/** 档位 → ttlSeconds；none 表示关闭自动断点。 */
export const retentionToPolicy = (
  retention: CacheRetention | undefined,
  base: CachePolicyObject,
): CachePolicyObject => {
  if (retention === undefined) return base
  if (retention === "none") return NONE
  return { ...base, ttlSeconds: CACHE_RETENTION_TTL_SECONDS[retention] }
}

// Resolution rules:
//   - undefined   → "auto" — caching is on by default. The math favors it:
//                   Anthropic 5m-cache write is 1.25x base, read is 0.1x,
//                   so a single reuse within 5 minutes already wins.
//   - "auto"      → tools + system + latest user msg.
//   - "none"      → no auto placement; manual `CacheHint`s still flow.
//   - object form → exactly what the caller asked for.
const resolve = (policy: CachePolicy | undefined): CachePolicyObject => {
  if (policy === undefined || policy === "auto") return AUTO
  if (policy === "none") return NONE
  return policy
}

// Protocols whose wire format ignores inline cache markers (OpenAI's implicit
// prefix caching, Gemini's implicit + out-of-band CachedContent). Skip the
// whole policy pass for these — emitting hints would be harmless but pointless.
const RESPECTS_INLINE_HINTS = new Set(["anthropic-messages", "bedrock-converse"])

const makeHint = (ttlSeconds: number | undefined): CacheHint =>
  ttlSeconds !== undefined ? new CacheHint({ type: "ephemeral", ttlSeconds }) : new CacheHint({ type: "ephemeral" })

const markLastTool = (tools: ReadonlyArray<ToolDefinition>, hint: CacheHint): ReadonlyArray<ToolDefinition> => {
  if (tools.length === 0) return tools
  const last = tools.length - 1
  if (tools[last]!.cache) return tools
  return tools.map((tool, i) => (i === last ? new ToolDefinition({ ...tool, cache: hint }) : tool))
}

const markLastSystem = (system: LLMRequest["system"], hint: CacheHint): LLMRequest["system"] => {
  if (system.length === 0) return system
  const last = system.length - 1
  if (system[last]!.cache) return system
  return system.map((part, i) => (i === last ? { ...part, cache: hint } : part))
}

const lastIndexOfRole = (messages: ReadonlyArray<Message>, role: Message["role"]): number =>
  messages.findLastIndex((m) => m.role === role)

// Mark the last text part of `messages[index]`. If no text part exists, mark
// the last content part regardless of type — that's the breakpoint position
// in tool-result-only messages too.
const markMessageAt = (messages: ReadonlyArray<Message>, index: number, hint: CacheHint): ReadonlyArray<Message> => {
  if (index < 0 || index >= messages.length) return messages
  const target = messages[index]!
  if (target.content.length === 0) return messages
  const lastTextIndex = target.content.findLastIndex((part) => part.type === "text")
  const markAt = lastTextIndex >= 0 ? lastTextIndex : target.content.length - 1
  const existing = target.content[markAt]!
  if ("cache" in existing && existing.cache) return messages
  const nextContent = target.content.map((part, i) => (i === markAt ? ({ ...part, cache: hint } as ContentPart) : part))
  const next = new Message({ ...target, content: nextContent })
  // Single pass over `messages`, substituting the one updated entry. Long
  // conversations call this on every request, so avoid `.map()` here — its
  // closure dispatch and identity copies show up in profiling.
  const result = messages.slice()
  result[index] = next
  return result
}

const markMessages = (
  messages: ReadonlyArray<Message>,
  strategy: NonNullable<CachePolicyObject["messages"]>,
  hint: CacheHint,
): ReadonlyArray<Message> => {
  if (messages.length === 0) return messages
  if (strategy === "latest-user-message") return markMessageAt(messages, lastIndexOfRole(messages, "user"), hint)
  if (strategy === "latest-assistant") return markMessageAt(messages, lastIndexOfRole(messages, "assistant"), hint)
  const start = Math.max(0, messages.length - strategy.tail)
  let next = messages
  for (let i = start; i < messages.length; i++) next = markMessageAt(next, i, hint)
  return next
}

export const applyCachePolicy = (request: LLMRequest): LLMRequest => {
  if (!RESPECTS_INLINE_HINTS.has(request.model.route.id)) return request
  // 保留档位优先于 policy 默认：object form 可显式声明，否则读 GYCCODE_CACHE_RETENTION。
  const explicitRetention =
    typeof request.cache === "object" && request.cache !== null ? request.cache.retention : undefined
  const policy = retentionToPolicy(resolveCacheRetention(explicitRetention), resolve(request.cache))
  if (!policy.tools && !policy.system && !policy.messages) return request

  const hint = makeHint(policy.ttlSeconds)
  const tools = policy.tools ? markLastTool(request.tools, hint) : request.tools
  const system = policy.system ? markLastSystem(request.system, hint) : request.system
  const messages = policy.messages ? markMessages(request.messages, policy.messages, hint) : request.messages

  if (tools === request.tools && system === request.system && messages === request.messages) return request
  return LLMRequest.update(request, { tools, system, messages })
}
