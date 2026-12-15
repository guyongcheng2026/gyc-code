import { LayerNode } from "@gyccode/core/effect/layer-node"
import { SessionV1 } from "@gyccode/core/v1/session"
import { ConfigV1 } from "@gyccode/core/v1/config/config"
import { Session } from "./session"
import { SessionID, MessageID, PartID } from "./schema"
import { Provider } from "@/provider/provider"
import { CACHE_FRIENDLY_TOOL_CHARS_LARGE, MessageV2 } from "./message-v2"
import { Token, estimateWithAPI } from "@/util/token"
import { SessionProcessor } from "./processor"
import { Agent } from "@/agent/agent"
import { Plugin } from "@/plugin"
import { Config } from "@/config/config"
import { NotFoundError } from "@/storage/storage"
import { Truncate } from "@/tool/truncate"

import { Effect, Layer, Context, Option } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { isOverflow as overflow, usable } from "./overflow"
import { serviceUse } from "@gyccode/core/effect/service-use"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { ProviderV2 } from "@gyccode/core/provider"
import { ModelV2 } from "@gyccode/core/model"
import { buildPrompt } from "@gyccode/core/session/compaction"
import { SessionCompactionEvent } from "@gyccode/schema/session-compaction-event"
import {
  selectMicrocompactParts,
  selectTimeBasedParts,
  shouldContinueAfterMicrocompact,
} from "./microcompact-select"
import { resolveOutputTokenMax } from "./llm/output-cap"
import { isAnthropicLike } from "./llm/context-1m"
import { isProtectedToolOutput, keepsTailOnTruncate, outputLengthOf, TOOL_OUTPUT_TAIL_CHARS } from "./compaction-evidence"
import { readMemories, stripKeyHeader, type MemoryEntry } from "../memory/memory-bridge"

export const Event = SessionCompactionEvent

export const PRUNE_MINIMUM = 20_000
export const PRUNE_PROTECT = 40_000
// 幻觉率 P1（H-05）：原为 ["skill"]，导致 read/grep/glob 的事实证据输出比 skill
// 更早被清，模型只能凭记忆复述代码 → 幻觉率上升。现统一走共享清单
// （见 ./compaction-evidence.ts，与 microcompact-select.ts 共用，避免漂移）：
// skill 无条件保护；read/grep/glob/bash 的短输出保护；超长输出走头尾截断保护；
// 写类工具（edit/write）不保护。
const DEFAULT_TAIL_TURNS = 2
const MIN_PRESERVE_RECENT_TOKENS = 2_000
const MAX_PRESERVE_RECENT_TOKENS = 8_000

// 2026-08-27 摘要式压缩：compact 后的工具输出替换为头部摘要再持久化。
// 超长输出截头保留前 TOOL_OUTPUT_MAX_CHARS 字符——工具输出首部通常是结论/
// 关键数据，尾部多为明细/样板。两点收益：①释放 SQLite 中的大文本（库膨胀
// 主因）；②序列化端不必再传全文。
//
// 2026-09-30 修正（幻觉率 P0）：原实现只追加一个「…」，既不说明省略了多少字符，
// 也不保留原文。read 工具自己生成的完整性标记（`(Showing lines X-Y of N. Use
// offset=N to continue.)`）位于输出**末尾**，正好被从头部下刀的切片吃掉，模型
// 因此完全看不出「这个文件后面还有内容」，极易基于前半段断言整个文件并编造
// 后半段的签名。现改为：原文落盘到截断目录，DB 里存头部摘要 + 省略字数 + 完整
// 路径，明确告知模型可回查。
export const TOOL_OUTPUT_MAX_CHARS = 2_000

/**
 * 从尾部取 n 个 UTF-16 码元，但不切开代理对。
 *
 * 直接 slice 可能把一个代理对劈成两半，落进上下文的是孤立代理项（U+D800..U+DFFF），
 * JSON 序列化后模型看到的是乱码，且这段尾部长度恰好是按码元算的，下游任何
 * 「按字符数截断」的二次处理都会把它留在边界上。
 * 切片起点若是高位代理（0xD800..0xDBFF），说明它属于一对、另一半在更前面，
 * 往前让一个码元即可。
 */
const safeTail = (output: string, n: number): string => {
  if (n <= 0) return ""
  let start = Math.max(0, output.length - n)
  const code = output.charCodeAt(start)
  if (start < output.length && code >= 0xd800 && code <= 0xdbff) start += 1
  return output.slice(start)
}

export const summarizeToolOutput = (output: string, fullPath: string, tool?: string): string => {
  if (output.length <= TOOL_OUTPUT_MAX_CHARS) return output
  // 证据类工具额外保尾部：read 的完整性标记（Showing lines X-Y of N）在末尾，
  // grep 的匹配行、bash 的报错也常在末尾，只留头部仍会让模型误判「这就是全部」。
  // 尾部长度有上限，不影响压缩预算。
  const withTail = keepsTailOnTruncate(tool) && output.length > TOOL_OUTPUT_MAX_CHARS + TOOL_OUTPUT_TAIL_CHARS
  const tail = withTail ? safeTail(output, TOOL_OUTPUT_TAIL_CHARS) : ""
  const omitted = output.length - TOOL_OUTPUT_MAX_CHARS - tail.length
  return [
    output.slice(0, TOOL_OUTPUT_MAX_CHARS),
    ...(withTail ? ["", "（中间内容已省略）", "", tail] : []),
    "",
    `[输出已截断：此处省略了 ${omitted} 个字符（共 ${output.length}）。`,
    `完整原文已保存到 ${fullPath}`,
    `如需后半段内容，请用 Read 配合 offset 读取该文件，或用 Grep 在其中检索。`,
    `不要仅凭以上片段断言整个文件的内容。`,
  ].join("\n")
}

// --- Microcompact ---
export const MICROCOMPACT_THRESHOLD = 0.9 // Start microcompact at 90% context usage
export const CACHE_PREFIX_KEEP = 20 // Keep first 20 messages for cache preservation
export const MAX_CONSECUTIVE_COMPACTION_FAILURES = 3 // Auto-compaction circuit breaker

export interface MicrocompactBlock {
  index: number
  content: string
  expired: boolean
}

/** Simple message type for microcompact operations */
interface Message {
  role: string
  content: string
}

export function microcompact(
  messages: readonly Message[],
  contextUsed: number,
  contextLimit: number,
): readonly Message[] {
  // contextLimit 为 0 时 ratio 会变成 Infinity/NaN，比较结果会让微压缩被误触发。
  if (contextLimit <= 0) return messages
  const ratio = contextUsed / contextLimit
  if (ratio < MICROCOMPACT_THRESHOLD) return messages

  // Keep cache prefix intact, mark middle blocks as expired
  const result: Message[] = []
  for (let i = 0; i < messages.length; i++) {
    // 索引取值可能是 undefined（noUncheckedIndexedAccess）：缺失即跳过，
    // 保持原"存在才处理该下标的语义"，不造替身消息。
    const msg = messages[i]
    if (msg === undefined) continue
    if (i < CACHE_PREFIX_KEEP || i >= messages.length - 5) {
      // Keep cache prefix and recent messages
      result.push(msg)
    } else if (msg.role === "tool") {
      // Mark expired tool outputs
      result.push({
        ...msg,
        content: "[This tool output has been compacted. The result was processed in earlier context.]",
      })
    } else {
      result.push(msg)
    }
  }
  return result
}

export interface PivotSelection {
  head: SessionV1.WithParts[]
  tail_start_id: MessageID
}

/** Select pivot-based partial compaction (up_to direction): compact everything
 * before the pivot message and keep the pivot plus everything after it. Returns
 * undefined when the pivot is missing or is the first message (nothing to
 * compact before it), so callers fall back to standard tail-turns selection. */
export function pivotTail(
  messages: readonly SessionV1.WithParts[],
  pivotMessageID: MessageID,
): PivotSelection | undefined {
  const pivotIndex = messages.findIndex((m) => m.info.id === pivotMessageID)
  if (pivotIndex <= 0) return undefined
  return {
    head: messages.slice(0, pivotIndex),
    tail_start_id: messages[pivotIndex]!.info.id,
  }
}

/**
 * Usage-anchored estimation (mirrors reference agent tokenCountWithEstimation).
 *
 * Walks backwards to find the last assistant message whose final step-finish
 * part carries real API usage. The anchor is the total context sent to the
 * model at that step (input + cache.read + cache.write) plus the tokens it
 * generated (output + reasoning), which become part of the next request's
 * input. Everything after the anchor is returned for local estimation.
 *
 * Only valid for a full conversation list (not a subset), since the anchor
 * measures cumulative context up to that step.
 */
export function findUsageAnchor(messages: SessionV1.WithParts[]): {
  anchorTokens: number
  toEstimate: SessionV1.WithParts[]
} {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg === undefined) continue
    if (msg.info.role !== "assistant") continue
    const stepFinish = msg.parts.findLast((p): p is SessionV1.StepFinishPart => p.type === "step-finish")
    if (!stepFinish) continue
    const t = stepFinish.tokens
    const contextAtStep = t.input + t.cache.read + t.cache.write
    if (contextAtStep > 0) {
      return {
        anchorTokens: contextAtStep + t.output + t.reasoning,
        toEstimate: messages.slice(i + 1),
      }
    }
  }
  return { anchorTokens: 0, toEstimate: messages }
}

type Turn = {
  start: number
  end: number
  id: MessageID
}

type Tail = {
  start: number
  id: MessageID
}

type CompletedCompaction = {
  userIndex: number
  assistantIndex: number
  summary: string | undefined
}

function summaryText(message: SessionV1.WithParts) {
  const text = message.parts
    .filter((part): part is SessionV1.TextPart => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n\n")
    .trim()
  if (!text) return undefined
  // 草稿剥离：若模型输出 <analysis>...</analysis><summary>...</summary>，只保留 <summary> 内容
  const summary = text.match(/<summary>([\s\S]*)<\/summary>/)
  const cleaned = (summary ? summary[1]! : text).trim()
  return cleaned || undefined
}

/** 剥离 memory 记忆写入时残留的 "#memory_<key>" 首行，只保留实际内容。 */
export function cleanMemoryValue(value: string): string {
  return stripKeyHeader(value)
}

/**
 * 掐断摘要的递归嵌套。
 *
 * 旧摘要本身已经带着它上一轮的「Previous context:」段，整体再拼进来只会让
 * 体积单调膨胀（实测库中出现过单条 424KB 的摘要，内部套了 10 层以上）。
 * 取最内层那一段：既不再加深嵌套，被嵌套的记忆条目也不会丢。
 */
const stripNestedPrevious = (summary: string) => {
  const marker = "Previous context:"
  const index = summary.lastIndexOf(marker)
  return index === -1 ? summary : summary.slice(index + marker.length).trim()
}

/**
 * 会话记忆快速压缩路径（对齐 reference agent trySessionMemoryCompaction）。
 *
 * 用后台已维护的 memory 记忆直接拼装摘要，免去一次完整 LLM 摘要调用。
 * 纯函数：记忆为空时返回 undefined，调用方回退到 LLM 摘要。
 * 输出包裹 <summary> 标签，与 LLM 摘要格式及 summaryText 解析保持一致。
 */
export function buildMemorySummary(
  memories: readonly MemoryEntry[],
  previousSummary?: string,
): string | undefined {
  const cleaned = memories.map((m) => cleanMemoryValue(m.value)).filter(Boolean)
  if (cleaned.length === 0) return undefined
  const memoryLines = cleaned.map((line) => `- ${line}`).join("\n")
  const parts: string[] = []
  if (previousSummary) parts.push(`Previous context:\n${stripNestedPrevious(previousSummary)}`)
  parts.push(`Key facts and decisions captured so far:\n${memoryLines}`)
  return `<summary>\n${parts.join("\n\n")}\n</summary>`
}

function completedCompactions(messages: SessionV1.WithParts[]) {
  const users = new Map<MessageID, number>()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg === undefined) continue
    if (msg.info.role !== "user") continue
    if (!msg.parts.some((part) => part.type === "compaction")) continue
    users.set(msg.info.id, i)
  }

  return messages.flatMap((msg, assistantIndex): CompletedCompaction[] => {
    if (msg.info.role !== "assistant") return []
    if (!msg.info.summary || !msg.info.finish || msg.info.error) return []
    const userIndex = users.get(msg.info.parentID)
    if (userIndex === undefined) return []
    return [{ userIndex, assistantIndex, summary: summaryText(msg) }]
  })
}

/**
 * 统计历史尾部连续失败的自动压缩次数：
 * 一条压缩尝试（带 compaction part 的 user 消息）若其后没有成功产出 summary 的 assistant 消息，记为失败。
 * 用于熔断：连续失败达到上限后停止自动压缩，避免每轮白烧 API。
 */
export function consecutiveCompactionFailures(messages: SessionV1.WithParts[]) {
  const successful = new Set(completedCompactions(messages).map((item) => messages[item.userIndex]?.info.id))
  let failures = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg === undefined) continue
    if (msg.info.role !== "user" || !msg.parts.some((part) => part.type === "compaction")) continue
    if (successful.has(msg.info.id)) break
    failures += 1
  }
  return failures
}

function preserveRecentBudget(input: { cfg: ConfigV1.Info; model: Provider.Model }) {
  return (
    input.cfg.compaction?.preserve_recent_tokens ??
    Math.min(MAX_PRESERVE_RECENT_TOKENS, Math.max(MIN_PRESERVE_RECENT_TOKENS, Math.floor(usable(input) * 0.25)))
  )
}

function turns(messages: SessionV1.WithParts[]) {
  const result: Turn[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg === undefined) continue
    if (msg.info.role !== "user") continue
    if (msg.parts.some((part) => part.type === "compaction")) continue
    result.push({
      start: i,
      end: messages.length,
      id: msg.info.id,
    })
  }
  for (let i = 0; i < result.length - 1; i++) {
    const cur = result[i]
    const next = result[i + 1]
    if (cur === undefined || next === undefined) continue
    cur.end = next.start
  }
  return result
}

function splitTurn(input: {
  messages: SessionV1.WithParts[]
  turn: Turn
  model: Provider.Model
  budget: number
  estimate: (input: { messages: SessionV1.WithParts[]; model: Provider.Model }) => Effect.Effect<number>
}) {
  return Effect.gen(function* () {
    if (input.budget <= 0) return undefined
    if (input.turn.end - input.turn.start <= 1) return undefined
    for (let start = input.turn.start + 1; start < input.turn.end; start++) {
      const message = input.messages[start]
      // Defensive: if turn bounds are ever out of sync with the messages array
      // (e.g. after a reorder), skip instead of asserting on an undefined item.
      if (!message) continue
      const size = yield* input.estimate({
        messages: input.messages.slice(start, input.turn.end),
        model: input.model,
      })
      if (size > input.budget) continue
      return {
        start,
        id: message.info.id,
      } satisfies Tail
    }
    return undefined
  })
}

export interface Interface {
  readonly isOverflow: (input: {
    tokens: SessionV1.Assistant["tokens"]
    model: Provider.Model
  }) => Effect.Effect<boolean>
  readonly microcompactIfNeeded: (input: {
    sessionID: SessionID
    model: Provider.Model
  }) => Effect.Effect<boolean>
  readonly prune: (input: { sessionID: SessionID }) => Effect.Effect<void>
  readonly process: (input: {
    parentID: MessageID
    messages: SessionV1.WithParts[]
    sessionID: SessionID
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<"continue" | "stop">
  readonly create: (input: {
    sessionID: SessionID
    agent: string
    model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
    auto: boolean
    overflow?: boolean
    pivot?: MessageID
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/SessionCompaction") {}

export const use = serviceUse(Service)

/**
 * Build an Anthropic countTokens adapter for API-backed token estimation, or
 * throw when no usable base URL / API key is available so callers fall back to
 * the local estimator. POSTs the serialized model messages to the Anthropic
 * Messages `count_tokens` endpoint (guarded by the `count-tokens` beta header)
 * using the model's own base URL and the provider's API key (provider options
 * `apiKey` or the provider `key`). A missing key, a non-Anthropic provider, a
 * network error, an invalid response, or a 10s request timeout all surface as
 * a throw, which `estimateWithAPI` converts into the local fallback.
 *
 * Limitation: the request body reuses the AI-SDK-shaped message array that
 * `estimate` already serialized (JSON round-trip), which is close to but not
 * byte-identical to the Anthropic wire format. Any rejection by the API falls
 * back to the local estimator, so this only affects accuracy, never availability.
 */
function makeCountTokensAdapter(
  model: Provider.Model,
  apiModel: string,
  providerInfo: Provider.Info | undefined,
): { countTokens: (text: string) => Promise<number> } {
  const baseURL = (model.api.url || "").replace(/\/+$/, "")
  const apiKey =
    (typeof providerInfo?.options?.apiKey === "string" && providerInfo.options.apiKey) || providerInfo?.key || undefined
  if (!baseURL || !apiKey) {
    throw new Error(`countTokens: no API key or base URL for ${model.providerID}/${model.api.id}`)
  }
  const url = baseURL.endsWith("/v1") ? `${baseURL}/messages/count_tokens` : `${baseURL}/v1/messages/count_tokens`
  return {
    countTokens: async (text: string) => {
      const messages = JSON.parse(text)
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "count-tokens-2025-05-15",
        },
        body: JSON.stringify({ model: apiModel, messages }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(`countTokens request failed: ${res.status} ${res.statusText}`)
      const data = (await res.json()) as { input_tokens?: unknown }
      const n = data.input_tokens
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
        throw new Error("countTokens returned an invalid input_tokens value")
      }
      return n
    },
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
      const config = yield* Config.Service
      const session = yield* Session.Service
      const truncate = yield* Truncate.Service
    const agents = yield* Agent.Service
    const plugin = yield* Plugin.Service
    const processors = yield* SessionProcessor.Service
    const provider = yield* Provider.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service

    const isOverflow = Effect.fn("SessionCompaction.isOverflow")(function* (input: {
      tokens: SessionV1.Assistant["tokens"]
      model: Provider.Model
    }) {
      const cfg = yield* config.get()
      return overflow({
        cfg,
        tokens: input.tokens,
        model: input.model,
        outputTokenMax: resolveOutputTokenMax(flags, cfg),
      })
    })

    // Mark the selected tool outputs as compacted and persist them. Shared by
    // the time-based and usage-based microcompact branches below.
    const markCompacted = Effect.fnUntraced(function* (parts: Array<SessionV1.ToolPart & { _msgIndex: number }>) {
      let changed = false
      for (const part of parts) {
        if (part.state.status === "completed") {
            part.state.time.compacted = Date.now()
            // 2026-08-27 摘要式压缩：把超长工具输出替换为头部摘要再持久化。
          // 收益：释放 SQLite 中的大文本（库膨胀主因，174MB→可观下降）。安全
          // 依据：aggregateToolCaps（message-v2.ts:217）与 serialization
          // （message-v2.ts:527）均已跳过 compacted part 的 output 全文。
          //
          // 2026-09-30（幻觉率 P0）：原文先落盘再截断。旧实现直接用
          // slice(0,2000)+「…」覆盖 DB，①不告知省略了多少字符，②永久销毁原文。
          if (typeof part.state.output === "string" && part.state.output.length > TOOL_OUTPUT_MAX_CHARS) {
            const full = part.state.output
            const saved = yield* truncate
              .write(full)
              .pipe(Effect.catchCause(() => Effect.succeed(null as string | null)))
            if (saved === null || saved === undefined) {
              // 落盘失败：保留原始完整输出，不截断、不销毁原文，避免数据丢失。
              // 仅记录错误，由下游按需截断显示。
              yield* Effect.logError("compaction spill failed; retaining full output", { outputLength: full.length })
            } else {
              part.state.output = summarizeToolOutput(full, saved, part.tool)
            }
          }
          yield* session.updatePart(part)
          changed = true
        }
      }
      if (changed) {
        // Compacting tool outputs invalidates the frozen per-callID truncation
        // decisions: aggregateToolCaps skips compacted parts, so their callIDs
        // leave stale entries behind in the module-level truncationDecisions map
        // (unbounded growth across repeated compactions). Reset so the next
        // serialization re-decides from the post-compaction tool set.
        MessageV2.resetTruncationDecisions()
      }
    })

    const microcompactIfNeeded = Effect.fn("SessionCompaction.microcompactIfNeeded")(function* (input: {
      sessionID: SessionID
      model: Provider.Model
    }) {
      const cfg = yield* config.get()
      if (cfg.compaction?.microcompact === false) return false
      const msgs = yield* session
        .messages({ sessionID: input.sessionID })
        .pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.succeed(undefined)))
      if (!msgs || msgs.length === 0) return false

      // Time-based trigger first: a long idle gap means the prompt cache
      // expired, so clear old tool results before the request shrinks what gets
      // rewritten. (Aligned with reference agent timeBasedMCConfig, but locally
      // configurable.) Default-on: fires with defaults (gap 60min / keep 5) when
      // not configured; only explicit `enabled: false` opts out. Falls through
      // to the usage-based check below (chaining).
      const tbm = cfg.compaction?.time_based_microcompact
      let clearedAny = false
      if (tbm?.enabled !== false) {
        const tSelected = selectTimeBasedParts(msgs, {
          gapMinutes: tbm?.gap_minutes ?? 60,
          keepRecent: tbm?.keep_recent ?? 5,
        })
        if (tSelected.length > 0) {
          yield* Effect.logDebug("microcompacting (time-based)", {
            "session.id": input.sessionID,
            count: tSelected.length,
          })
          yield* markCompacted(tSelected)
          clearedAny = true
        }
      }

      const used = yield* estimate({ messages: msgs, model: input.model, anchored: true })
      const limit = usable({ cfg, model: input.model, outputTokenMax: resolveOutputTokenMax(flags, cfg) })
      const selected = limit > 0 ? selectMicrocompactParts(msgs, used, limit) : []
      if (selected.length > 0) {
        yield* Effect.logDebug("microcompacting", {
          "session.id": input.sessionID,
          count: selected.length,
          usage: Math.round((used / limit) * 100),
        })
        yield* markCompacted(selected)
      }
      // Did real work (time-based or usage-based) -> true so the caller
      // continues (overflow was reduced). Nothing cleared -> false so the caller
      // escalates to full compaction instead of busy-looping.
      return shouldContinueAfterMicrocompact(clearedAny, limit > 0, selected.length > 0)
    })
    const estimate = Effect.fn("SessionCompaction.estimate")(function* (input: {
      messages: SessionV1.WithParts[]
      model: Provider.Model
      /** When true, use usage-anchored estimation (only for full conversation). */
      anchored?: boolean
    }) {
      // Usage-anchored estimation (mirrors reference agent tokenCountWithEstimation):
      // find the last assistant message's step-finish part with real API usage as
      // anchor, then only estimate messages after it locally. This avoids O(n)
      // re-serialization of the entire conversation on every check.
      // Only valid when estimating the full conversation (anchored=true).
      const { anchorTokens, toEstimate } = input.anchored
        ? findUsageAnchor(input.messages)
        : { anchorTokens: 0, toEstimate: input.messages }

      if (toEstimate.length === 0) return anchorTokens

      const msgs = yield* MessageV2.toModelMessagesEffect(toEstimate, input.model)
      const text = JSON.stringify(msgs)
      const cfgInfo = yield* config.get()
      const mode = cfgInfo.token_counting?.mode ?? "local"
      if (mode === "local") return anchorTokens + Token.estimate(text)
      // Non-Anthropic providers do not implement the Anthropic count_tokens
      // endpoint; skip straight to the local estimator instead of paying a
      // guaranteed-failing round trip.
      if (!isAnthropicLike(input.model)) return anchorTokens + Token.estimate(text)
      // API-backed counting (mode "api" / "auto"): Anthropic countTokens with a
      // local fallback on any failure (missing key, non-Anthropic provider,
      // network error, invalid response). "auto" is exactly this behavior;
      // "api" keeps the same fallback so a flaky endpoint can never block
      // compaction.
      // api_model defaults to the model's own id when unset.
      const apiModel = cfgInfo.token_counting?.api_model ?? input.model.api.id
      const providerInfo = yield* provider.getProvider(input.model.providerID)
      const count = yield* Effect.tryPromise(() =>
        estimateWithAPI(text, {
          api: makeCountTokensAdapter(input.model, apiModel, providerInfo),
          model: apiModel,
        }),
      ).pipe(Effect.catch(() => Effect.succeed(Token.estimate(text))))
      return anchorTokens + count
    })

    const select = Effect.fn("SessionCompaction.select")(function* (input: {
      messages: SessionV1.WithParts[]
      cfg: ConfigV1.Info
      model: Provider.Model
      pivot?: MessageID
    }) {
      if (input.pivot) {
        const selected = pivotTail(input.messages, input.pivot)
        if (selected) return selected
        yield* Effect.logDebug("compaction: pivot fallback to tail-turns", { "pivot.id": input.pivot })
      }
      const limit = input.cfg.compaction?.tail_turns ?? DEFAULT_TAIL_TURNS
      if (limit <= 0) return { head: input.messages, tail_start_id: undefined }
      const budget = preserveRecentBudget({ cfg: input.cfg, model: input.model })
      const all = turns(input.messages)
      if (!all.length) return { head: input.messages, tail_start_id: undefined }
      const recent = all.slice(-limit)
      const sizes = yield* Effect.forEach(
        recent,
        (turn) =>
          estimate({
            messages: input.messages.slice(turn.start, turn.end),
            model: input.model,
          }),
        { concurrency: 1 },
      )

      let total = 0
      let keep: Tail | undefined
      for (let i = recent.length - 1; i >= 0; i--) {
        const turn = recent[i]!
        const size = sizes[i]
        // sizes 与 recent 非同源，索引处可能未定义：原行为是 NaN 比较落空后走 split 分支，
        // 这里显式判存在，避免 NaN 参与运算（语义不变）。
        if (size !== undefined && total + size <= budget) {
          total += size
          keep = { start: turn.start, id: turn.id }
          continue
        }
        const remaining = budget - total
        const split = yield* splitTurn({
          messages: input.messages,
          turn,
          model: input.model,
          budget: remaining,
          estimate,
        })
        if (split) keep = split
        else if (!keep) {
          yield* Effect.logDebug("tail fallback", { budget, size, total })
        }
        break
      }

      if (!keep || keep.start === 0) return { head: input.messages, tail_start_id: undefined }
      return {
        head: input.messages.slice(0, keep.start),
        tail_start_id: keep.id,
      }
    })

    // goes backwards through parts until there are PRUNE_PROTECT tokens worth of tool
    // calls, then erases output of older tool calls to free context space
    const prune = Effect.fn("SessionCompaction.prune")(function* (input: { sessionID: SessionID }) {
      const cfg = yield* config.get()
      if (!cfg.compaction?.prune) return
      yield* Effect.logDebug("pruning")

      const msgs = yield* session
        .messages({ sessionID: input.sessionID })
        .pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.succeed(undefined)))
      if (!msgs) return

      let total = 0
      let pruned = 0
      const toPrune: SessionV1.ToolPart[] = []
      let turns = 0

      loop: for (let msgIndex = msgs.length - 1; msgIndex >= 0; msgIndex--) {
        const msg = msgs[msgIndex]
        if (msg === undefined) continue
        if (msg.info.role === "user") turns++
        if (turns < 2) continue
        if (msg.info.role === "assistant" && msg.info.summary) break loop
        for (let partIndex = msg.parts.length - 1; partIndex >= 0; partIndex--) {
          const part = msg.parts[partIndex]
          if (part === undefined) continue
          if (part.type !== "tool") continue
          if (part.state.status !== "completed") continue
          if (isProtectedToolOutput(part.tool, outputLengthOf(part.state.output))) continue
          if (part.state.time.compacted) break loop
          const estimate = Token.estimate(part.state.output)
          total += estimate
          if (total <= PRUNE_PROTECT) continue
          pruned += estimate
          toPrune.push(part)
        }
      }

      yield* Effect.logDebug("found", { pruned, total })
      if (pruned > PRUNE_MINIMUM) {
        for (const part of toPrune) {
          if (part.state.status === "completed") {
            part.state.time.compacted = Date.now()
            yield* session.updatePart(part)
          }
        }
        yield* Effect.logDebug("pruned", { count: toPrune.length })
      }
    })

    const processCompaction = Effect.fn("SessionCompaction.process")(function* (input: {
      parentID: MessageID
      messages: SessionV1.WithParts[]
      sessionID: SessionID
      auto: boolean
      overflow?: boolean
    }) {
      const parent = input.messages.findLast((m) => m.info.id === input.parentID)
      if (!parent || parent.info.role !== "user") {
        throw new Error(`Compaction parent must be a user message: ${input.parentID}`)
      }
      const userMessage = parent.info
      const compactionPart = parent.parts.find((part): part is SessionV1.CompactionPart => part.type === "compaction")

      let messages = input.messages
      let replay:
        | {
            info: SessionV1.User
            parts: SessionV1.Part[]
          }
        | undefined
      if (input.overflow) {
        const idx = input.messages.findIndex((m) => m.info.id === input.parentID)
        for (let i = idx - 1; i >= 0; i--) {
          const msg = input.messages[i]
          if (msg === undefined) continue
          if (msg.info.role === "user" && !msg.parts.some((p) => p.type === "compaction")) {
            replay = { info: msg.info, parts: msg.parts }
            messages = input.messages.slice(0, i)
            break
          }
        }
        const hasContent =
          replay && messages.some((m) => m.info.role === "user" && !m.parts.some((p) => p.type === "compaction"))
        if (!hasContent) {
          replay = undefined
          messages = input.messages
        }
      }

      const agent = yield* agents.get("compaction")
      // P0-3：压缩摘要属低强度任务（manual 十一章），compaction agent 未显式配置
      // 模型时优先 small_model，无可用小模型再回退主对话模型，避免摘要占用主力模型。
      //
      // 会话记录的模型 / small_model / compaction agent 指定的模型都可能已从服务商目录
      // 消失（改名、下线、切换 provider）。此处原先直接 orDie：一旦发生，压缩阶段抛出
      // 不可捕获的 defect，整轮 prompt 500，TUI 弹「发送提示词失败」——与 runLoop 主模型
      // 解析修复前是同一个坑。改为与主循环同一策略：逐个尝试，最终退化到配置里的默认模型。
      const tryModel = (providerID: ProviderV2.ID, modelID: ModelV2.ID) =>
        provider.getModel(providerID, modelID).pipe(Effect.option)
      const agentModel = agent.model
        ? yield* tryModel(agent.model.providerID, agent.model.modelID)
        : Option.none<Provider.Model>()
      const smallModel = agent.model ? undefined : yield* provider.getSmallModel(userMessage.model.providerID)
      const sessionModel = yield* tryModel(userMessage.model.providerID, userMessage.model.modelID)
      // 注意 tryModel 已返回 Option，这里不能再套 Effect.option：
      // 双层 Option 会让 defaultModel 变成 Option<Option<Model>>，
      // 下面 Option.isSome 判断拿到的是内层 Option 而不是模型，类型直接崩。
      const defaultModel = yield* provider.defaultModel().pipe(
        Effect.flatMap((d) => tryModel(d.providerID, d.modelID)),
        Effect.catch(() => Effect.succeed(Option.none<Provider.Model>())),
      )
      const model =
        (Option.isSome(agentModel) ? agentModel.value : undefined) ??
        smallModel ??
        (Option.isSome(sessionModel) ? sessionModel.value : undefined) ??
        (Option.isSome(defaultModel) ? defaultModel.value : undefined)
      if (!model) {
        // 连默认模型都取不到＝配置层面没有可用模型，属不可恢复，保留 defect 语义但给出可定位信息。
        return yield* Effect.die(
          new Error(
            `压缩无法进行：会话模型 ${userMessage.model.providerID}/${userMessage.model.modelID} 与默认模型均不可用`,
          ),
        )
      }
      const cfg = yield* config.get()
      const history = compactionPart && messages.at(-1)?.info.id === input.parentID ? messages.slice(0, -1) : messages
      const prior = completedCompactions(history)
      const hidden = new Set(prior.flatMap((item) => [item.userIndex, item.assistantIndex]))
      const previousSummary = prior.at(-1)?.summary
      const selected = yield* select({
        messages: history.filter((_, index) => !hidden.has(index)),
        cfg,
        model,
        pivot: compactionPart?.pivot_message_id,
      })
      // Allow plugins to inject context or replace compaction prompt.
      const compacting = yield* plugin.trigger(
        "experimental.session.compacting",
        { sessionID: input.sessionID },
        { context: [], prompt: undefined },
      )
      const nextPrompt = compacting.prompt ?? buildPrompt({ previousSummary, context: compacting.context })

      // Session-memory fast compaction path (mirrors reference agent trySessionMemoryCompaction):
      // if memories are available, build the summary directly from them and
      // skip the full LLM summary call. Falls through to the LLM path when no
      // memories exist or the feature is disabled.
      let fastPathSummary: string | undefined
      if (cfg.compaction?.session_memory_compaction !== false) {
        const memories = yield* Effect.promise(() => readMemories())
        fastPathSummary = buildMemorySummary(memories, previousSummary)
        if (fastPathSummary) {
          yield* Effect.logDebug("compaction: using session-memory fast path", {
            "session.id": input.sessionID,
            memories: memories.length,
          })
        }
      }

      const ctx = yield* InstanceState.context
      const msg: SessionV1.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: input.parentID,
        sessionID: input.sessionID,
        mode: "compaction",
        agent: "compaction",
        variant: userMessage.model.variant,
        summary: true,
        path: {
          cwd: ctx.directory,
          root: ctx.worktree,
        },
        cost: 0,
        tokens: {
          output: 0,
          input: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        modelID: model.id,
        providerID: model.providerID,
        time: {
          created: Date.now(),
        },
      }
      yield* session.updateMessage(msg)

      let result: "compact" | "stop" | "continue"
      if (fastPathSummary) {
        // Fast path: write the memory-based summary directly, no LLM call.
        yield* session.updatePart({
          id: PartID.ascending(),
          messageID: msg.id,
          sessionID: input.sessionID,
          type: "text",
          text: fastPathSummary,
          time: { start: Date.now(), end: Date.now() },
        })
        msg.finish = "stop"
        yield* session.updateMessage(msg)
        result = "continue"
      } else {
        let msgs: SessionV1.WithParts[]
        try {
          msgs = structuredClone(selected.head)
        } catch {
          // structuredClone 无法克隆含函数/Date/RegExp/循环引用的对象，
          // 克隆失败时降级为原对象，避免压缩路径中断。
          msgs = selected.head
        }
        yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })
        const modelMessages = yield* MessageV2.toModelMessagesEffect(msgs, model, {
          stripMedia: true,
          // P0-3（H-03 收尾）：基线取大窗口预算 8K，使 read/grep/glob 命中
          // TOOL_TYPE_CAPS 的 4K 证据上限（原扁平 2K 会把 4K 压回 2K，判官/摘要
          // 看到的证据比主循环更少）。TOOL_OUTPUT_MAX_CHARS 常量本身语义不变，
          // 仍用于摘要头部与落盘失败分支。
          toolOutputMaxChars: CACHE_FRIENDLY_TOOL_CHARS_LARGE,
        })
        const processor = yield* processors.create({
          assistantMessage: msg,
          sessionID: input.sessionID,
          model,
        })
        result = yield* processor.process({
          user: userMessage,
          agent,
          sessionID: input.sessionID,
          tools: {},
          system: [],
          messages: [
            ...modelMessages,
            {
              role: "user",
              content: [{ type: "text", text: nextPrompt }],
            },
          ],
          model,
        })

        if (result === "compact") {
          processor.message.error = new SessionV1.ContextOverflowError({
            message: replay
              ? "Conversation history too large to compact - exceeds model context limit"
              : "Session too large to compact - context exceeds model limit even after stripping media",
          }).toObject()
          processor.message.finish = "error"
          yield* session.updateMessage(processor.message)
          return "stop"
        }
      }

      if (compactionPart && selected.tail_start_id && compactionPart.tail_start_id !== selected.tail_start_id) {
        yield* session.updatePart({
          ...compactionPart,
          tail_start_id: selected.tail_start_id,
        })
      }

      if (result === "continue" && input.auto) {
        if (replay) {
          const original = replay.info
          const replayMsg = yield* session.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: input.sessionID,
            time: { created: Date.now() },
            agent: original.agent,
            model: original.model,
            format: original.format,
            tools: original.tools,
            system: original.system,
          })
          for (const part of replay.parts) {
            if (part.type === "compaction") continue
            const replayPart =
              part.type === "file" && MessageV2.isMedia(part.mime)
                ? { type: "text" as const, text: `[Attached ${part.mime}: ${part.filename ?? "file"}]` }
                : part
            yield* session.updatePart({
              ...replayPart,
              id: PartID.ascending(),
              messageID: replayMsg.id,
              sessionID: input.sessionID,
            })
          }
        }

        if (!replay) {
          const info = yield* provider.getProvider(userMessage.model.providerID)
          // 会话模型可能已下线：autocontinue 只是压缩后的续跑装饰，取不到模型就跳过它，
          // 绝不让「模型目录变更」演变成整轮 prompt 的 defect（历史表现为「发送提示词失败」）。
          const continueModel = yield* provider
            .getModel(userMessage.model.providerID, userMessage.model.modelID)
            .pipe(Effect.option)
          if (
            info &&
            Option.isSome(continueModel) &&
            (yield* plugin.trigger(
              "experimental.compaction.autocontinue",
              {
                sessionID: input.sessionID,
                agent: userMessage.agent,
                model: continueModel.value,
                provider: {
                  source: info.source,
                  info,
                  options: info.options,
                },
                message: userMessage,
                overflow: input.overflow === true,
              },
              { enabled: true },
            )).enabled
          ) {
            const continueMsg = yield* session.updateMessage({
              id: MessageID.ascending(),
              role: "user",
              sessionID: input.sessionID,
              time: { created: Date.now() },
              agent: userMessage.agent,
              model: userMessage.model,
            })
            const text =
              (input.overflow
                ? "The previous request exceeded the provider's size limit due to large media attachments. The conversation was compacted and media files were removed from context. If the user was asking about attached images or files, explain that the attachments were too large to process and suggest they try again with smaller or fewer files.\n\n"
                : "") +
              "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed."
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: continueMsg.id,
              sessionID: input.sessionID,
              type: "text",
              // Internal marker for auto-compaction followups so provider plugins
              // can distinguish them from manual post-compaction user prompts.
              // This is not a stable plugin contract and may change or disappear.
              metadata: { compaction_continue: true },
              synthetic: true,
              text,
              time: {
                start: Date.now(),
                end: Date.now(),
              },
            })
          }
        }
      }

      // msg.error covers both paths: the fast path never sets it, and the LLM
      // path mutates the same object via processor.message.
      if (msg.error) return "stop"
      if (result === "continue") {
        // A successful compaction rewrites the conversation head into a summary,
        // so any frozen per-callID truncation decisions built from the
        // pre-compaction tool outputs are stale. Drop them together with the
        // compacted-part entries created by microcompact/prune so the cache
        // stays bounded and the next serialization re-decides from the new
        // context (this previously only logged "cache invalidated" without
        // touching the actual session cache).
        MessageV2.resetTruncationDecisions()
        yield* Effect.logDebug("compaction: truncation cache cleared", { sessionID: input.sessionID })
        yield* events.publish(Event.Compacted, { sessionID: input.sessionID })
      }
      return result
    })

    const create = Effect.fn("SessionCompaction.create")(function* (input: {
      sessionID: SessionID
      agent: string
      model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
      auto: boolean
      overflow?: boolean
      pivot?: MessageID
    }) {
      const msg = yield* session.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        model: input.model,
        sessionID: input.sessionID,
        agent: input.agent,
        time: { created: Date.now() },
      })
      yield* session.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "compaction",
        auto: input.auto,
        overflow: input.overflow,
        pivot_message_id: input.pivot,
      })
    })

    return Service.of({
      isOverflow,
      microcompactIfNeeded,
      prune,
      process: processCompaction,
      create,
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    Config.node,
    Session.node,
    Truncate.node,
    Agent.node,
    Plugin.node,
    SessionProcessor.node,
    Provider.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
  ],
})

export * as SessionCompaction from "./compaction"

