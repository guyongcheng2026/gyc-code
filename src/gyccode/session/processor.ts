import { LayerNode } from "@gyccode/core/effect/layer-node"
import { PermissionV1 } from "@gyccode/core/v1/permission"
import { Image } from "@/image/image"
import { SessionV1 } from "@gyccode/core/v1/session"
import { Cause, Deferred, Effect, Exit, Layer, Context, Scope, Schema } from "effect"
import * as Stream from "effect/Stream"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Snapshot } from "@/snapshot"
import { Session } from "./session"
import { LLM } from "./llm"
import { MessageV2 } from "./message-v2"
import { isOverflow } from "./overflow"
import { PartID } from "./schema"
import type { SessionID } from "./schema"
import { SessionRetry } from "./retry"
import { SessionStatus } from "./status"
import { SessionSummary } from "./summary"
import type { Provider } from "@/provider/provider"
import { Question } from "@/question"
import { errorMessage } from "@/util/error"
import { isRecord } from "@/util/record"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@gyccode/core/database/database"
import { Usage, type LLMEvent } from "@gyccode/llm"
import { Usage as UsageBilling } from "@/billing/usage"
import { sql } from "drizzle-orm"
import { loadCacheAnchors, persistCacheAnchors, trackCacheDrift } from "./cache-anchor"

// 会话级 cacheRead 锚点：与该会话上一次请求比较（消息内 step 累计口径对单
// step 消息恒为 0，跨消息前缀漂移 100% 漏检——实测 cacheDrift 告警 0 条）。
// C-08：锚点改为启动时从 state 目录恢复，避免重启后首轮必然漏报漂移。
const cacheDriftAnchors = loadCacheAnchors()

const DOOM_LOOP_THRESHOLD = 3
export type Result = "compact" | "stop" | "continue"

/**
 * C-08：判断这条 assistant 消息是不是压缩产生的。
 *
 * compaction.ts 造消息时同时打了 `mode: "compaction"` 与 `summary: true`。
 * 这里两个都认：只认一个会在另一种构造路径下漏标，压缩开销又会混进 task.cost。
 */
function isCompactionMessage(message: { mode?: string; summary?: boolean }): boolean {
  return message.mode === "compaction" || message.summary === true
}

export interface Handle {
  readonly message: SessionV1.Assistant
  readonly updateToolCall: (
    toolCallID: string,
    update: (part: SessionV1.ToolPart) => SessionV1.ToolPart,
  ) => Effect.Effect<SessionV1.ToolPart | undefined>
  readonly completeToolCall: (
    toolCallID: string,
    output: {
      title: string
      metadata: Record<string, any>
      output: string
      attachments?: SessionV1.FilePart[]
    },
  ) => Effect.Effect<void>
  readonly process: (streamInput: LLM.StreamInput) => Effect.Effect<Result>
}

type Input = {
  assistantMessage: SessionV1.Assistant
  sessionID: SessionID
  model: Provider.Model
}

export interface Interface {
  readonly create: (input: Input) => Effect.Effect<Handle>
}

type ToolCall = {
  partID: SessionV1.ToolPart["id"]
  messageID: SessionV1.ToolPart["messageID"]
  sessionID: SessionV1.ToolPart["sessionID"]
  done: Deferred.Deferred<void>
}

interface ProcessorContext extends Input {
  toolcalls: Record<string, ToolCall>
  shouldBreak: boolean
  snapshot: string | undefined
  blocked: boolean
  needsCompaction: boolean
  currentText: SessionV1.TextPart | undefined
  reasoningMap: Record<string, SessionV1.ReasoningPart>
}

type StreamEvent = LLMEvent

export class Service extends Context.Service<Service, Interface>()("@gyccode/SessionProcessor") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const session = yield* Session.Service
    const config = yield* Config.Service
    const snapshot = yield* Snapshot.Service
    const agents = yield* Agent.Service
    const llm = yield* LLM.Service
    const permission = yield* Permission.Service
    const plugin = yield* Plugin.Service
    const summary = yield* SessionSummary.Service
    const scope = yield* Scope.Scope
    const status = yield* SessionStatus.Service
    const image = yield* Image.Service
    const events = yield* EventV2Bridge.Service
    const database = yield* Database.Service
    const billing = yield* UsageBilling.Service

    const create = Effect.fn("SessionProcessor.create")(function* (input: Input) {
      // Pre-capture snapshot before the LLM stream starts. The AI SDK
      // may execute tools internally before emitting start-step events,
      // so capturing inside the event handler can be too late.
      const initialSnapshot = yield* snapshot.track()
      const ctx: ProcessorContext = {
        assistantMessage: input.assistantMessage,
        sessionID: input.sessionID,
        model: input.model,
        toolcalls: {},
        shouldBreak: false,
        snapshot: initialSnapshot,
        blocked: false,
        needsCompaction: false,
        currentText: undefined,
        reasoningMap: {},
      }
      let aborted = false

      const parse = (e: unknown) =>
        MessageV2.fromError(e, {
          providerID: input.model.providerID,
          aborted,
        })

      const settleToolCall = Effect.fn("SessionProcessor.settleToolCall")(function* (toolCallID: string) {
        const done = ctx.toolcalls[toolCallID]?.done
        delete ctx.toolcalls[toolCallID]
        if (done) yield* Deferred.succeed(done, undefined).pipe(Effect.ignore)
      })

      const readToolCall = Effect.fn("SessionProcessor.readToolCall")(function* (toolCallID: string) {
        const call = ctx.toolcalls[toolCallID]
        if (!call) return undefined
        const part = yield* session.getPart({
          partID: call.partID,
          messageID: call.messageID,
          sessionID: call.sessionID,
        })
        if (!part || part.type !== "tool") {
          delete ctx.toolcalls[toolCallID]
          return undefined
        }
        return { call, part }
      })

      const updateToolCall = Effect.fn("SessionProcessor.updateToolCall")(function* (
        toolCallID: string,
        update: (part: SessionV1.ToolPart) => SessionV1.ToolPart,
      ) {
        const match = yield* readToolCall(toolCallID)
        if (!match) return undefined
        const part = yield* session.updatePartLive(update(match.part))
        ctx.toolcalls[toolCallID] = {
          ...match.call,
          partID: part.id,
          messageID: part.messageID,
          sessionID: part.sessionID,
        }
        return part
      })

      const completeToolCall = Effect.fn("SessionProcessor.completeToolCall")(function* (
        toolCallID: string,
        output: {
          title: string
          metadata: Record<string, any>
          output: string
          attachments?: SessionV1.FilePart[]
        },
      ) {
        const match = yield* readToolCall(toolCallID)
        if (!match || match.part.state.status !== "running") return
        yield* Effect.withSpan(
          Effect.gen(function* () {
            yield* session.updatePart({
              ...match.part,
              state: {
                status: "completed",
                input: match.part.state.input,
                output: output.output,
                metadata: output.metadata,
                title: output.title,
                time: {
                start:
                  (match.part.state as { time?: { start: number } }).time?.start ?? Date.now(),
                end: Date.now(),
              },
                attachments: output.attachments,
              },
            })
            yield* settleToolCall(toolCallID)
            // D2：工具步落库决策轨迹，与 LLM 步共享同一 trace_id，step_type 标识为 tool。
            yield* database.db.run(sql`INSERT INTO \`decision_trace\` (
              \`id\`, \`session_id\`, \`step_type\`, \`trace_id\`, \`span_id\`,
              \`message_id\`, \`tool_name\`, \`cost_usd\`,
              \`tokens_input\`, \`tokens_output\`, \`tokens_reasoning\`,
              \`tokens_cache_read\`, \`tokens_cache_write\`, \`time_created\`
            ) VALUES (
              ${`dt_${Date.now()}_${Math.random().toString(36).slice(2)}`},
              ${ctx.sessionID},
              ${"tool"},
              ${`trace_${ctx.sessionID}_${ctx.assistantMessage.id}`},
              ${`span_tool_${toolCallID}`},
              ${ctx.assistantMessage.id},
              ${match.part.state.input?.tool ?? match.part.tool},
              ${0},
              ${0},
              ${0},
              ${0},
              ${0},
              ${0},
              ${Date.now()}
            )`).pipe(Effect.orDie)
          }),
          "Tool.step",
          {
            attributes: {
              "tool.id": toolCallID,
              "tool.name": match.part.state.input?.tool ?? match.part.tool,
              "session.id": ctx.sessionID,
              "message.id": ctx.assistantMessage.id,
              "cost.usd": 0,
            },
          },
        )
      })

      const failToolCall = Effect.fn("SessionProcessor.failToolCall")(function* (toolCallID: string, error: unknown) {
        const match = yield* readToolCall(toolCallID)
        // P1-3: Also settle pending tools (not just running) to avoid cleanup timeout delay
        if (!match || (match.part.state.status !== "running" && match.part.state.status !== "pending")) return false
        yield* Effect.withSpan(
          Effect.gen(function* () {
            yield* session.updatePart({
              ...match.part,
              state: {
                status: "error",
                input: match.part.state.input,
                error: errorMessage(error),
                // Keep metadata streamed while running so failures retain progress detail (e.g. execute's child calls).
                metadata: "metadata" in match.part.state ? match.part.state.metadata : undefined,
                time: { start: "time" in match.part.state ? match.part.state.time.start : Date.now(), end: Date.now() },
              },
            })
            if (error instanceof PermissionV1.RejectedError || error instanceof Question.RejectedError) {
              ctx.blocked = ctx.shouldBreak
            }
            yield* settleToolCall(toolCallID)
            // D2：工具步失败也落库决策轨迹，与 LLM 步共享同一 trace_id，step_type 标识为 tool。
            yield* database.db.run(sql`INSERT INTO \`decision_trace\` (
              \`id\`, \`session_id\`, \`step_type\`, \`trace_id\`, \`span_id\`,
              \`message_id\`, \`tool_name\`, \`cost_usd\`,
              \`tokens_input\`, \`tokens_output\`, \`tokens_reasoning\`,
              \`tokens_cache_read\`, \`tokens_cache_write\`, \`time_created\`
            ) VALUES (
              ${`dt_${Date.now()}_${Math.random().toString(36).slice(2)}`},
              ${ctx.sessionID},
              ${"tool"},
              ${`trace_${ctx.sessionID}_${ctx.assistantMessage.id}`},
              ${`span_tool_${toolCallID}`},
              ${ctx.assistantMessage.id},
              ${match.part.state.input?.tool ?? match.part.tool},
              ${0},
              ${0},
              ${0},
              ${0},
              ${0},
              ${0},
              ${Date.now()}
            )`).pipe(Effect.orDie)
            return true
          }),
          "Tool.step",
          {
            attributes: {
              "tool.id": toolCallID,
              "tool.name": match.part.state.input?.tool ?? match.part.tool,
              "session.id": ctx.sessionID,
              "message.id": ctx.assistantMessage.id,
              "tool.status": "error",
              "cost.usd": 0,
            },
          },
        )
      })

      const finishReasoning = Effect.fn("SessionProcessor.finishReasoning")(function* (reasoningID: string) {
        // P2 修复：使用 in 操作符检查 key 存在性，但后续访问假设值非 undefined
        const entry = ctx.reasoningMap[reasoningID]
        if (entry === undefined) return
        // oxlint-disable-next-line no-self-assign -- reactivity trigger
        entry.text = entry.text
        entry.time = { ...entry.time, end: Date.now() }
        yield* session.updatePartLive(entry)
        delete ctx.reasoningMap[reasoningID]
      })

      const ensureToolCall = Effect.fn("SessionProcessor.ensureToolCall")(function* (input: {
        id: string
        name: string
        providerExecuted?: boolean
      }) {
        const existing = yield* readToolCall(input.id)
        if (existing) {
          if (!input.providerExecuted || existing.part.metadata?.providerExecuted) return existing
          const part = yield* session.updatePartLive({
            ...existing.part,
            metadata: { ...existing.part.metadata, providerExecuted: true },
          })
          ctx.toolcalls[input.id] = {
            ...existing.call,
            partID: part.id,
            messageID: part.messageID,
            sessionID: part.sessionID,
          }
          return { call: ctx.toolcalls[input.id], part }
        }
        const part = yield* session.updatePartLive({
          id: PartID.ascending(),
          messageID: ctx.assistantMessage.id,
          sessionID: ctx.assistantMessage.sessionID,
          type: "tool",
          tool: input.name,
          callID: input.id,
          state: { status: "pending", input: {}, raw: "" },
          metadata: input.providerExecuted ? { providerExecuted: true } : undefined,
        } satisfies SessionV1.ToolPart)
        ctx.toolcalls[input.id] = {
          done: yield* Deferred.make<void>(),
          partID: part.id,
          messageID: part.messageID,
          sessionID: part.sessionID,
        }
        return { call: ctx.toolcalls[input.id], part }
      })

      const isFilePart = (value: unknown): value is SessionV1.FilePart => Schema.is(SessionV1.FilePart)(value)

      const toolResultOutput = (
        value: Extract<StreamEvent, { type: "tool-result" }>,
      ): { title: string; metadata: Record<string, any>; output: string; attachments?: SessionV1.FilePart[] } => {
        if (isRecord(value.result.value) && typeof value.result.value.output === "string") {
          return {
            title: typeof value.result.value.title === "string" ? value.result.value.title : value.name,
            metadata: isRecord(value.result.value.metadata) ? value.result.value.metadata : {},
            output: value.result.value.output,
            attachments: Array.isArray(value.result.value.attachments)
              ? value.result.value.attachments.filter(isFilePart)
              : undefined,
          }
        }
        return {
          title: value.name,
          metadata: value.result.type === "json" && isRecord(value.result.value) ? value.result.value : {},
          output:
            typeof value.result.value === "string" ? value.result.value : (JSON.stringify(value.result.value) ?? ""),
        }
      }

      const handleEvent = Effect.fnUntraced(function* (value: StreamEvent) {
        switch (value.type) {
          case "reasoning-start":
            if (value.id in ctx.reasoningMap) return
            ctx.reasoningMap[value.id] = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "reasoning",
              text: "",
              time: { start: Date.now() },
              metadata: value.providerMetadata,
            }
            const startedReasoning = ctx.reasoningMap[value.id]
            if (startedReasoning === undefined) return
            yield* session.updatePartLive(startedReasoning)
            return

          case "reasoning-delta":
            // Match dev: silently drop orphan deltas (no preceding reasoning-start).
            if (!(value.id in ctx.reasoningMap)) return
            const deltaReasoning = ctx.reasoningMap[value.id]
            if (deltaReasoning === undefined) return
            deltaReasoning.text += value.text
            if (value.providerMetadata) deltaReasoning.metadata = value.providerMetadata
            yield* session.updatePartDelta({
              sessionID: deltaReasoning.sessionID,
              messageID: deltaReasoning.messageID,
              partID: deltaReasoning.id,
              field: "text",
              delta: value.text,
            })
            return

          case "reasoning-end":
            const endedReasoning = ctx.reasoningMap[value.id]
            if (value.providerMetadata && endedReasoning !== undefined) {
              endedReasoning.metadata = value.providerMetadata
            }
            yield* finishReasoning(value.id)
            return

          case "tool-input-start":
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.name}`)
            }
            yield* ensureToolCall(value)
            return

          case "tool-input-delta":
            yield* ensureToolCall(value)
            return

          case "tool-input-end": {
            yield* ensureToolCall(value)
            return
          }

          case "tool-call": {
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.name}`)
            }
            const existing = yield* ensureToolCall(value)
            // P1-2: Skip re-execution if tool was already completed/errored (e.g. on retry replay)
            if (existing && (existing.part.state.status === "completed" || existing.part.state.status === "error")) {
              return
            }
            const input = isRecord(value.input) ? value.input : { value: value.input }
            yield* updateToolCall(value.id, (match) => ({
              ...match,
              tool: value.name,
              state:
                match.state.status === "running"
                  ? { ...match.state, input }
                  : {
                      status: "running",
                      input,
                      time: { start: Date.now() },
                    },
              metadata: match.metadata?.providerExecuted
                ? { ...value.providerMetadata, providerExecuted: true }
                : value.providerMetadata,
            }))

            const parts = yield* MessageV2.parts(ctx.assistantMessage.id).pipe(
              Effect.provideService(Database.Service, database),
            )
            const recentParts = parts.slice(-DOOM_LOOP_THRESHOLD)

            // 签名提到循环外：原先每轮迭代都重新序列化同一份 input（N 次），
            // 现在只算一次；part 侧仍需逐个序列化，但 tool/status 两个短路条件
            // 已排在前面，只有同名工具的已完成 part 才会走到这一步。
            const inputSignature = JSON.stringify(input)
            if (
              recentParts.length !== DOOM_LOOP_THRESHOLD ||
              !recentParts.every(
                (part) =>
                  part.type === "tool" &&
                  part.tool === value.name &&
                  part.state.status !== "pending" &&
                  JSON.stringify(part.state.input) === inputSignature,
              )
            ) {
              return
            }

            const agent = yield* agents.get(ctx.assistantMessage.agent)
            yield* permission.ask({
              permission: "doom_loop",
              patterns: [value.name],
              sessionID: ctx.assistantMessage.sessionID,
              metadata: { tool: value.name, input },
              always: [value.name],
              ruleset: agent.permission,
            })
            return
          }

          case "tool-result": {
            const toolCall = yield* readToolCall(value.id)
            if (!toolCall && value.result.type === "error") return
            // P1-4: Early return for non-existent tool calls to avoid wasted image normalization
            if (!toolCall) return
            if (value.result.type === "error") {
              yield* failToolCall(value.id, value.result.value)
              return
            }
            const rawOutput = toolResultOutput(value)
            const normalized = yield* Effect.forEach(rawOutput.attachments ?? [], (attachment) =>
              attachment.mime.startsWith("image/")
                ? image.normalize(attachment).pipe(
                    Effect.catchIf(
                      (error) => error instanceof Image.ResizerUnavailableError,
                      () => Effect.succeed(attachment),
                    ),
                    Effect.exit,
                  )
                : Effect.succeed(Exit.succeed<SessionV1.FilePart>(attachment)),
            )
            const omitted = normalized.filter(Exit.isFailure).length
            const attachments = normalized.filter(Exit.isSuccess).map((item) => item.value)
            const output = {
              ...rawOutput,
              output:
                omitted === 0
                  ? rawOutput.output
                  : `${rawOutput.output}\n\n[${omitted} image${omitted === 1 ? "" : "s"} omitted: could not be resized below the image size limit.]`,
              attachments: attachments.length ? attachments : undefined,
            }
            yield* completeToolCall(value.id, output)
            return
          }

          case "tool-error": {
            yield* failToolCall(value.id, value.error ?? new Error(value.message))
            return
          }

          case "provider-error":
            throw new Error(value.message)

          case "step-start":
            // P1-5: Flush orphaned currentText before creating new step-start part
            if (ctx.currentText) {
              const textEnd = Date.now()
              ctx.currentText.time = { start: ctx.currentText.time?.start ?? textEnd, end: textEnd }
              yield* session.updatePart(ctx.currentText)
              ctx.currentText = undefined
            }
            if (!ctx.snapshot) ctx.snapshot = yield* snapshot.track()
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.sessionID,
              snapshot: ctx.snapshot,
              type: "step-start",
            })
            return

          case "step-finish": {
            const completedSnapshot = yield* snapshot.track()
            yield* Effect.forEach(Object.keys(ctx.reasoningMap), finishReasoning)
            const usage = Session.getUsage({
              model: ctx.model,
              usage: value.usage ?? new Usage({}),
              metadata: value.providerMetadata,
            })
            // 可观测：会话级跨消息检测（与上一次请求的 cacheRead 比较；消息内
            // step 累计口径对单 step 恒为 0，跨消息漂移会漏检）。命中骤降
            // （system prompt 漂移/压缩/工具集变化/注入重算）时告警并落盘 gyccode.log。
            const curCacheRead = usage.tokens.cache?.read ?? 0
            // 口径依据 src/llm/schema/events.ts 不变式：inputTokens 含缓存（全协议
            // 一致），getUsage 已减去 read/write 得到 input，加回即原始 inputTokens。
            const curInputTotal =
              (usage.tokens.input ?? 0) + curCacheRead + (usage.tokens.cache?.write ?? 0)
            usage.tokens.cacheDrift = trackCacheDrift(cacheDriftAnchors, input.sessionID, {
              cacheRead: curCacheRead,
              inputTokens: curInputTotal,
            })
            persistCacheAnchors(cacheDriftAnchors)
            if (usage.tokens.cacheDrift) {
              yield* Effect.logWarning("prompt cache drift detected", {
                "session.id": input.sessionID,
                messageID: input.assistantMessage.id,
                model: `${ctx.model.providerID}/${ctx.model.id}`,
                inputTokens: usage.tokens.input ?? 0,
                cacheRead: usage.tokens.cache?.read ?? 0,
                ...usage.tokens.cacheDrift,
              })
            }
            ctx.assistantMessage.finish = value.reason
            ctx.assistantMessage.cost += usage.cost
            // 累计全部 token 字段（含 cache.read/write），不能只加 total：
            // 否则 message 落库的 tokens.cache.read 恒为 0，db cache 命中率失真。
            ctx.assistantMessage.tokens = {
              total: (ctx.assistantMessage.tokens.total ?? 0) + (usage.tokens.total ?? 0),
              input: (ctx.assistantMessage.tokens.input ?? 0) + (usage.tokens.input ?? 0),
              output: (ctx.assistantMessage.tokens.output ?? 0) + (usage.tokens.output ?? 0),
              reasoning: (ctx.assistantMessage.tokens.reasoning ?? 0) + (usage.tokens.reasoning ?? 0),
              cache: {
                read: (ctx.assistantMessage.tokens.cache?.read ?? 0) + (usage.tokens.cache?.read ?? 0),
                write: (ctx.assistantMessage.tokens.cache?.write ?? 0) + (usage.tokens.cache?.write ?? 0),
              },
            }
            yield* session.updatePart({
              id: PartID.ascending(),
              reason: value.reason,
              snapshot: completedSnapshot,
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "step-finish",
              // C-08：标出压缩开销，让 projectTaskUsage 不把它算进本轮任务产出。
              // 费用照常进 cost_ledger / session.cost —— 钱确实花了，只是不算任务成本。
              compaction: isCompactionMessage(ctx.assistantMessage),
              tokens: usage.tokens,
              cost: usage.cost,
            })
            yield* session.updateMessage(ctx.assistantMessage).pipe(
              Effect.withSpan("LLM.step", {
                attributes: {
                  "cost.usd": usage.cost,
                  "model": `${ctx.model.providerID}/${ctx.model.id}`,
                  "session.id": ctx.sessionID,
                  "message.id": ctx.assistantMessage.id,
                  "tokens.input": usage.tokens.input ?? 0,
                  "tokens.output": usage.tokens.output ?? 0,
                  "tokens.reasoning": usage.tokens.reasoning ?? 0,
                  "tokens.cache.read": usage.tokens.cache?.read ?? 0,
                  "tokens.cache.write": usage.tokens.cache?.write ?? 0,
                },
              }),
            )
            // E3：决策轨迹落库——每一步模型推理各自一条轨迹，关联 costUSD 与 token 明细。
            yield* database.db.run(sql`INSERT INTO \`decision_trace\` (
              \`id\`, \`session_id\`, \`step_type\`, \`trace_id\`, \`span_id\`,
              \`message_id\`, \`tool_name\`, \`cost_usd\`,
              \`tokens_input\`, \`tokens_output\`, \`tokens_reasoning\`,
              \`tokens_cache_read\`, \`tokens_cache_write\`, \`time_created\`
            ) VALUES (
              ${`dt_${Date.now()}_${Math.random().toString(36).slice(2)}`},
              ${ctx.sessionID},
              ${"llm"},
              ${`trace_${ctx.sessionID}_${ctx.assistantMessage.id}`},
              ${`span_llm_${ctx.assistantMessage.id}`},
              ${ctx.assistantMessage.id},
              ${null},
              ${usage.cost},
              ${usage.tokens.input ?? 0},
              ${usage.tokens.output ?? 0},
              ${usage.tokens.reasoning ?? 0},
              ${usage.tokens.cache?.read ?? 0},
              ${usage.tokens.cache?.write ?? 0},
              ${Date.now()}
            )`)
            // 积分上报：后台异步，不阻塞本步；服务端不可达时由 Usage 内部降级
            yield* billing
              .report({
                sessionID: ctx.sessionID,
                stepID: ctx.assistantMessage.id,
                modelID: `${ctx.model.providerID}/${ctx.model.id}`,
                tokensInput: usage.tokens.input ?? 0,
                tokensOutput: usage.tokens.output ?? 0,
                tokensCacheRead: usage.tokens.cache?.read ?? 0,
                tokensCacheWrite: usage.tokens.cache?.write ?? 0,
                costUSD: usage.cost,
              })
              .pipe(Effect.forkIn(scope))
            if (ctx.snapshot) {
              const patch = yield* snapshot.patch(ctx.snapshot)
              if (patch.files.length) {
                yield* session.updatePart({
                  id: PartID.ascending(),
                  messageID: ctx.assistantMessage.id,
                  sessionID: ctx.sessionID,
                  type: "patch",
                  hash: patch.hash,
                  files: patch.files,
                })
              }
              ctx.snapshot = undefined
            }
            yield* summary
              .summarize({
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.parentID,
              })
              .pipe(Effect.ignore, Effect.forkIn(scope))
            if (
              !ctx.assistantMessage.summary &&
              isOverflow({ cfg: yield* config.get(), tokens: usage.tokens, model: ctx.model })
            ) {
              ctx.needsCompaction = true
            }
            return
          }

          case "text-start":
            // 同一 step 内可能出现多次 text-start（多文本块 provider）：必须先收尾上一个
            // part，否则它会永远没有 time.end，且后续 delta/end 都不再命中它。
            if (ctx.currentText) {
              const textEnd = Date.now()
              ctx.currentText.time = { start: ctx.currentText.time?.start ?? textEnd, end: textEnd }
              yield* session.updatePart(ctx.currentText)
              ctx.currentText = undefined
            }
            ctx.currentText = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "text",
              text: "",
              time: { start: Date.now() },
              metadata: value.providerMetadata,
            }
            yield* session.updatePartLive(ctx.currentText)
            return

          case "text-delta":
            if (!ctx.currentText) return
            ctx.currentText.text += value.text
            if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            yield* session.updatePartDelta({
              sessionID: ctx.currentText.sessionID,
              messageID: ctx.currentText.messageID,
              partID: ctx.currentText.id,
              field: "text",
              delta: value.text,
            })
            return

          case "text-end":
            if (!ctx.currentText) return
            // oxlint-disable-next-line no-self-assign -- reactivity trigger
            ctx.currentText.text = ctx.currentText.text
            ctx.currentText.text = (yield* plugin.trigger(
              "experimental.text.complete",
              {
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.id,
                partID: ctx.currentText.id,
              },
              { text: ctx.currentText.text },
            )).text
            {
              const end = Date.now()
              ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
            }
            if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            yield* session.updatePart(ctx.currentText)
            ctx.currentText = undefined
            return

          case "finish":
            // finish 事件此前被完全丢弃：provider 借此携带的终结信息会静默消失，
            // 至少保留一条调试日志便于排查「最后一帧没被处理」这类问题。
            yield* Effect.logDebug("session processor received finish event")
            return
        }
      })

      const cleanup = Effect.fn("SessionProcessor.cleanup")(function* () {
        if (ctx.snapshot) {
          const patch = yield* snapshot.patch(ctx.snapshot)
          if (patch.files.length) {
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.sessionID,
              type: "patch",
              hash: patch.hash,
              files: patch.files,
            })
          }
          ctx.snapshot = undefined
        }

        if (ctx.currentText) {
          const end = Date.now()
          ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
          yield* session.updatePart(ctx.currentText)
          ctx.currentText = undefined
        }

        for (const part of Object.values(ctx.reasoningMap)) {
          const end = Date.now()
          yield* session.updatePart({
            ...part,
            time: { start: part.time.start ?? end, end },
          })
        }
        ctx.reasoningMap = {}

        yield* Effect.forEach(
          Object.values(ctx.toolcalls),
          (call) => Deferred.await(call.done).pipe(Effect.timeout("250 millis"), Effect.ignore),
          { concurrency: "unbounded" },
        )

        for (const toolCallID of Object.keys(ctx.toolcalls)) {
          const match = yield* readToolCall(toolCallID)
          if (!match) continue
          const part = match.part
          const end = Date.now()
          const metadata = "metadata" in part.state && isRecord(part.state.metadata) ? part.state.metadata : {}
          yield* session.updatePart({
            ...part,
            state: {
              ...part.state,
              status: "error",
              error: "Tool execution aborted",
              metadata: { ...metadata, interrupted: true },
              time: { start: "time" in part.state ? part.state.time.start : end, end },
            },
          })
        }
        ctx.toolcalls = {}
        ctx.assistantMessage.time.completed = Date.now()
        yield* session.updateMessage(ctx.assistantMessage)
      })

      const halt = Effect.fn("SessionProcessor.halt")(function* (e: unknown) {
        yield* Effect.logError("process", {
          "session.id": input.sessionID,
          messageID: input.assistantMessage.id,
          error: errorMessage(e),
          stack: e instanceof Error ? e.stack : undefined,
        })
        const error = parse(e)
        if (SessionV1.ContextOverflowError.isInstance(error)) {
          if ((yield* config.get()).compaction?.auto === false && !ctx.assistantMessage.summary) {
            ctx.assistantMessage.error = error
            ctx.assistantMessage.finish = "error"
            yield* events.publish(Session.Event.Error, { sessionID: ctx.sessionID, error })
            yield* status.set(ctx.sessionID, { type: "idle" })
            return
          }
          ctx.needsCompaction = true
          yield* events.publish(Session.Event.Error, { sessionID: ctx.sessionID, error })
          yield* status.set(ctx.sessionID, { type: "idle" })
          return
        }
        ctx.assistantMessage.error = error
        // 终态限流（额度耗尽，fatal 快速失败）：把原始 429 文案替换为带升级/重置
        // 信息的友好消息，确保放弃重试后用户可见失败原因与出路
        const limit = SessionRetry.actionFor(error, input.model.providerID)
        // error.data 为多形态联合（含无 message 字段的 {} 成员），读写都需先收窄；
        // 此分支已确认 message 存在且为 string，断言安全。
        const errorData = error.data as { message?: string } | undefined
        if (limit && typeof errorData?.message === "string") {
          errorData.message = limit.message
        }
        yield* events.publish(Session.Event.Error, {
          sessionID: ctx.assistantMessage.sessionID,
          error: ctx.assistantMessage.error,
        })
        yield* status.set(ctx.sessionID, { type: "idle" })
      })

      const process = Effect.fn("SessionProcessor.process")(function* (streamInput: LLM.StreamInput) {
        // 每条消息处理一次的高频 trace，与 llm.ts 的「stream」同理降为 DEBUG。
        yield* Effect.logDebug("process", {
          "session.id": input.sessionID,
          messageID: input.assistantMessage.id,
        })
        ctx.needsCompaction = false
        ctx.shouldBreak = (yield* config.get()).experimental?.continue_loop_on_deny !== true

        return yield* Effect.gen(function* () {
          yield* Effect.gen(function* () {
            ctx.currentText = undefined
            ctx.reasoningMap = {}
            yield* status.set(ctx.sessionID, { type: "busy" })
            const stream = llm.stream(streamInput)

            yield* stream.pipe(
              Stream.tap((event) => handleEvent(event)),
              Stream.takeUntil(() => ctx.needsCompaction),
              Stream.runDrain,
            )
          }).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                aborted = true
                if (!ctx.assistantMessage.error) {
                  yield* halt(new DOMException("Aborted", "AbortError"))
                }
              }),
            ),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) => Effect.fail(Cause.squash(cause)),
            ),
            Effect.retry(
              SessionRetry.policy({
                provider: input.model.providerID,
                parse,
                set: (info) => {
                  return status.set(ctx.sessionID, {
                    type: "retry",
                    attempt: info.attempt,
                    message: info.message,
                    action: info.action,
                    next: info.next,
                  })
                },
              }),
            ),
            Effect.catch(halt),
            Effect.ensuring(cleanup()),
          )

          if (ctx.needsCompaction) return "compact"
          if (ctx.blocked || ctx.assistantMessage.error) return "stop"
          return "continue"
        })
      })

      return {
        get message() {
          return ctx.assistantMessage
        },
        updateToolCall,
        completeToolCall,
        process,
      } satisfies Handle
    })

    return Service.of({ create })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    Session.node,
    Config.node,
    Snapshot.node,
    Agent.node,
    LLM.node,
    Permission.node,
    Plugin.node,
    SessionSummary.node,
    SessionStatus.node,
    Image.node,
    EventV2Bridge.node,
    Database.node,
    UsageBilling.node,
  ],
})

export * as SessionProcessor from "./processor"
