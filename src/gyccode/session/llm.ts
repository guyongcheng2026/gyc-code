import { LayerNode } from "@gyccode/core/effect/layer-node"
import { llmClient } from "@gyccode/core/effect/app-node-platform"
import { PermissionV1 } from "@gyccode/core/v1/permission"
import { Provider } from "@/provider/provider"
import { SessionV1 } from "@gyccode/core/v1/session"
import { serviceUse } from "@gyccode/core/effect/service-use"
import { Context, Effect, Layer, Semaphore } from "effect"
import * as Stream from "effect/Stream"
import { streamText, wrapLanguageModel, type ModelMessage, type Tool } from "ai"
import type { LLMEvent } from "@gyccode/llm"
import { LLMClient } from "@gyccode/llm/route"
import type { LLMClientService } from "@gyccode/llm/route"
import { GitLabWorkflowLanguageModel } from "gitlab-ai-provider"
import { ProviderTransform } from "@/provider/transform"
import { Config } from "@/config/config"
import type { Agent } from "@/agent/agent"
import type { MessageV2 } from "./message-v2"
import { Plugin } from "@/plugin"
import { Permission } from "@/permission"
import { EventV2Bridge } from "@/event-v2-bridge"
import { EventV2 } from "@gyccode/core/event"
import { Wildcard } from "@/util/wildcard"
import { SessionID } from "@/session/schema"
import { Auth } from "@/auth"
import { EffectBridge } from "@/effect/bridge"
import { RuntimeFlags } from "@/effect/runtime-flags"
import * as Option from "effect/Option"
import * as OtelTracer from "@effect/opentelemetry/Tracer"
import { LLMAISDK } from "./llm/ai-sdk"
import { LLMNativeRuntime } from "./llm/native-runtime"
import { LLMRequestPrep } from "./llm/request"
import { resolveOutputTokenMax } from "./llm/output-cap"
import {
  streamWithIdleTimeout,
  resolveStreamIdleTimeout,
  resolveMaxConcurrentStreams,
  withFirstEventTimeout,
  withFirstTokenLatency,
  resolveFirstTokenTimeout,
} from "./llm-timeout"

export const OUTPUT_TOKEN_MAX = ProviderTransform.OUTPUT_TOKEN_MAX

export type StreamInput = {
  user: SessionV1.User
  sessionID: string
  parentSessionID?: string
  model: Provider.Model
  agent: Agent.Info
  permission?: PermissionV1.Ruleset
  system: string[]
  messages: ModelMessage[]
  small?: boolean
  tools: Record<string, Tool>
  retries?: number
  toolChoice?: "auto" | "required" | "none"
  /** Override the max output tokens for this request (e.g. 64k escalate on output-length truncation). */
  maxOutputTokensOverride?: number
}

export type StreamRequest = StreamInput & {
  abort: AbortSignal
}

export interface Interface {
  readonly stream: (input: StreamInput) => Stream.Stream<LLMEvent, unknown>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/LLM") {}

export const use = serviceUse(Service)

const live: Layer.Layer<
  Service,
  never,
  | Auth.Service
  | Config.Service
  | Provider.Service
  | Plugin.Service
  | Permission.Service
  | EventV2Bridge.Service
  | LLMClientService
  | RuntimeFlags.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const auth = yield* Auth.Service
    const config = yield* Config.Service
    const provider = yield* Provider.Service
    const plugin = yield* Plugin.Service
    const perm = yield* Permission.Service
    const events = yield* EventV2Bridge.Service
    const llmClient = yield* LLMClient.Service
    const flags = yield* RuntimeFlags.Service

    // Global concurrency gate for LLM streams. Ten parallel subagents would
    // otherwise open 10+ concurrent streams against the provider at once;
    // free/queued channels reply slowly or reset, causing idle timeouts and
    // CPU spikes. Extra streams wait for a permit instead of hammering the API.
    const maxStreams = resolveMaxConcurrentStreams(yield* config.get())
    const semaphore = yield* Semaphore.make(maxStreams)
    yield* Effect.logInfo("llm concurrency limit", { maxStreams })

    const run = Effect.fn("LLM.run")(function* (input: StreamRequest) {
      // 每流一条的高频 trace：默认 INFO 会每天写数千行日志，降为 DEBUG 按需查看。
      yield* Effect.logDebug("stream", {
        providerID: input.model.providerID,
        modelID: input.model.id,
        "session.id": input.sessionID,
        small: (input.small ?? false).toString(),
        agent: input.agent.name,
        mode: input.agent.mode,
      })

      const [language, cfg, info] = yield* Effect.all(
        [
          provider.getLanguage(input.model),
          config.get(),
          auth.get(input.model.providerID),
        ],
        { concurrency: "unbounded" },
      )
      const item = yield* provider.getProvider(input.model.providerID)
      if (!item) return yield* Effect.fail(new Error(`Provider not found: ${input.model.providerID}`))

      const isWorkflow = language instanceof GitLabWorkflowLanguageModel
      const prepared = yield* LLMRequestPrep.prepare({
        ...input,
        provider: item,
        auth: info,
        plugin,
        flags,
        isWorkflow,
        language: cfg.language,
        // Effective output-token cap: runtime flag wins, else the config
        // `llm.output_token_max` value (default 32k is applied downstream).
        outputTokenMax: resolveOutputTokenMax(flags, cfg),
        // API-native context management: when `compaction.api_context_management`
        // is configured, surface it to prepare so it can merge the beta header
        // and attach the `context_management` request options for Anthropic-lineage
        // providers.
        apiContextManagement: cfg.compaction?.api_context_management
          ? {
              enabled: cfg.compaction.api_context_management.enabled ?? false,
              trigger_threshold: cfg.compaction.api_context_management.trigger_threshold,
              keep_target: cfg.compaction.api_context_management.keep_target,
              clear_thinking: cfg.compaction.api_context_management.clear_thinking,
              clear_tool_uses: cfg.compaction.api_context_management.clear_tool_uses,
              thinking_turns: cfg.compaction.api_context_management.thinking_turns,
            }
          : undefined,
        thinkingBudgetTokens: cfg.llm?.thinking_budget_tokens,
      })

      // Wire up toolExecutor for DWS workflow models so that tool calls
      // from the workflow service are executed via gyccode's tool system
      // and results sent back over the WebSocket.
      const bridge = yield* EffectBridge.make()
      if (language instanceof GitLabWorkflowLanguageModel) {
        const workflowModel = language as GitLabWorkflowLanguageModel & {
          sessionID?: string
          sessionPreapprovedTools?: string[]
          approvalHandler?: (approvalTools: { name: string; args: string }[]) => Promise<{ approved: boolean }>
        }
        workflowModel.sessionID = input.sessionID
        workflowModel.systemPrompt = prepared.system.join("\n")
        workflowModel.toolExecutor = async (toolName, argsJson, _requestID) => {
          const t = prepared.tools[toolName]
          if (!t || !t.execute) {
            return { result: "", error: `Unknown tool: ${toolName}` }
          }
          try {
            const result = await t.execute!(JSON.parse(argsJson), {
              toolCallId: _requestID,
              messages: input.messages,
              abortSignal: input.abort,
              context: undefined,
            })
            const output = typeof result === "string" ? result : (result?.output ?? JSON.stringify(result))
            return {
              result: output,
              metadata: typeof result === "object" ? result?.metadata : undefined,
              title: typeof result === "object" ? result?.title : undefined,
            }
          } catch (e: unknown) {
            const errMsg = e instanceof Error ? e.message : String(e)
            const errStack = e instanceof Error ? e.stack : undefined
            bridge.fork(
              Effect.logError("workflow tool execution failed", {
                toolName,
                requestID: _requestID,
                "session.id": input.sessionID,
                error: errMsg,
                stack: errStack,
              }),
            )
            return { result: "", error: errMsg }
          }
        }

        const ruleset = Permission.merge(input.agent.permission ?? [], input.permission ?? [])
        workflowModel.sessionPreapprovedTools = Object.keys(prepared.tools).filter((name) => {
          const match = ruleset.findLast((rule) => Wildcard.match(name, rule.permission))
          return !match || match.action !== "ask"
        })

        // P2 修复：限制 Set 大小避免无限增长，并使用 LRU 淘汰旧条目
        const APPROVED_TOOLS_MAX = 1000
        const approvedToolsForSession = new Set<string>()
        workflowModel.approvalHandler = bridge.bind(async (approvalTools) => {
          const uniqueNames = [...new Set(approvalTools.map((t: { name: string }) => t.name))] as string[]
          // Auto-approve tools that were already approved in this session
          // (prevents infinite approval loops for server-side MCP tools)
          if (uniqueNames.every((name) => approvedToolsForSession.has(name))) {
            return { approved: true }
          }
          // 防止 Set 无限增长
          if (approvedToolsForSession.size >= APPROVED_TOOLS_MAX) {
            const entries = [...approvedToolsForSession]
            approvedToolsForSession.clear()
            entries.slice(-Math.floor(APPROVED_TOOLS_MAX / 2)).forEach((n) => approvedToolsForSession.add(n))
          }

          const id = PermissionV1.ID.ascending()
          let unsub: EventV2.Unsubscribe | undefined
          try {
            unsub = await bridge.promise(
              events.listen((event) => {
                if (event.type !== Permission.Event.Replied.type) return Effect.void
                const data = event.data as EventV2.Data<typeof Permission.Event.Replied>
                if (data.requestID !== id) return Effect.void
                void data.reply
                return Effect.void
              }),
            )
            const toolPatterns = approvalTools.map((t: { name: string; args: string }) => {
              try {
                const parsed = JSON.parse(t.args) as Record<string, unknown>
                const title = (parsed?.title ?? parsed?.name ?? "") as string
                return title ? `${t.name}: ${title}` : t.name
              } catch {
                return t.name
              }
            })
            const uniquePatterns = [...new Set(toolPatterns)] as string[]
            await bridge.promise(
              perm.ask({
                id,
                sessionID: SessionID.make(input.sessionID),
                permission: "workflow_tool_approval",
                patterns: uniquePatterns,
                metadata: { tools: approvalTools },
                always: uniquePatterns,
                ruleset: [],
              }),
            )
            for (const name of uniqueNames) approvedToolsForSession.add(name)
            workflowModel.sessionPreapprovedTools = [...(workflowModel.sessionPreapprovedTools ?? []), ...uniqueNames]
            return { approved: true }
          } catch {
            return { approved: false }
          } finally {
            if (unsub) await bridge.promise(unsub)
          }
        })
      }

      // Runtime seam: native is an opt-in adapter over @gyccode/llm. It
      // either returns a ready LLMEvent stream or a concrete fallback reason.
      if (flags.experimentalNativeLlm) {
        const native = LLMNativeRuntime.stream({
          model: input.model,
          provider: item,
          auth: info,
          llmClient,
          messages: prepared.messages,
          tools: prepared.tools,
          toolChoice: input.toolChoice,
          temperature: prepared.params.temperature,
          topP: prepared.params.topP,
          topK: prepared.params.topK,
          maxOutputTokens: prepared.params.maxOutputTokens,
          providerOptions: prepared.params.options,
          headers: prepared.headers,
          abort: input.abort,
        })
        if (native.type === "supported") {
          yield* Effect.logDebug("llm runtime selected", {
            "llm.runtime": "native",
            "llm.provider": input.model.providerID,
            "llm.model": input.model.id,
          })
          return {
            type: "native" as const,
            stream: native.stream,
          }
        }
        yield* Effect.logDebug("llm runtime selected", {
          "llm.runtime": "ai-sdk",
          "llm.provider": input.model.providerID,
          "llm.model": input.model.id,
          "llm.native_unsupported_reason": native.reason,
        })
        yield* Effect.logInfo("native runtime unavailable; falling back to ai-sdk", {
          providerID: input.model.providerID,
          modelID: input.model.id,
          "session.id": input.sessionID,
          small: (input.small ?? false).toString(),
          agent: input.agent.name,
          mode: input.agent.mode,
          reason: native.reason,
        })
      }

      yield* Effect.logDebug("llm runtime selected", {
        "llm.runtime": "ai-sdk",
        "llm.provider": input.model.providerID,
        "llm.model": input.model.id,
      })
      // Default runtime path: AI SDK owns provider execution and tool dispatch;
      // LLMAISDK.toLLMEvents below normalizes fullStream parts for the processor.
      return {
        type: "ai-sdk" as const,
        result: streamText({
          onError(error) {
            bridge.fork(
              Effect.logError("stream error", {
                providerID: input.model.providerID,
                modelID: input.model.id,
                "session.id": input.sessionID,
                small: (input.small ?? false).toString(),
                agent: input.agent.name,
                mode: input.agent.mode,
                error,
              }),
            )
          },
          // Copilot returns the authoritative billed amount only in provider-specific response fields.
          includeRawChunks: input.model.providerID.includes("github-copilot"),
          async experimental_repairToolCall(failed) {
            const lower = failed.toolCall.toolName.toLowerCase()
            if (lower !== failed.toolCall.toolName && prepared.tools[lower]) {
              return {
                ...failed.toolCall,
                toolName: lower,
              }
            }
            return {
              ...failed.toolCall,
              input: JSON.stringify({
                tool: failed.toolCall.toolName,
                error: failed.error.message,
              }),
              toolName: "invalid",
            }
          },
          temperature: prepared.params.temperature,
          topP: prepared.params.topP,
          topK: prepared.params.topK,
          seed: prepared.params.seed,
          providerOptions: ProviderTransform.providerOptions(input.model, prepared.params.options),
          activeTools: Object.keys(prepared.tools).filter((x) => x !== "invalid"),
          tools: prepared.tools,
          toolChoice: input.toolChoice,
          maxOutputTokens: prepared.params.maxOutputTokens,
          abortSignal: input.abort,
          headers: prepared.headers,
          allowSystemInMessages: true,
          maxRetries: input.retries ?? 0,
          messages: prepared.messages,
          model: wrapLanguageModel({
            model: language,
            middleware: [
              {
                specificationVersion: "v3" as const,
                async transformParams(args) {
                  if (args.type === "stream") {
                    // @ts-expect-error
                    args.params.prompt = ProviderTransform.message(
                      args.params.prompt,
                      input.model,
                      prepared.messageTransformOptions,
                    )
                  }
                  return args.params
                },
              },
            ],
          }),
            experimental_telemetry: {
              isEnabled: cfg.experimental?.openTelemetry ?? true,
              functionId: "session.llm",
            },
        }),
      }
    })

    const stream: Interface["stream"] = (input) =>
      Stream.scoped(
        Stream.unwrap(
          Effect.gen(function* () {
            const ctrl = yield* Effect.acquireRelease(
              Effect.sync(() => new AbortController()),
              (ctrl) => Effect.sync(() => ctrl.abort()),
            )

            const cfg = yield* config.get()
            // TTFT 基准点：从发起请求（含并发 permit 等待）开始计时，故放在 run 之前
            const ttftStartedAt = Date.now()
            // P2 修复（2026-10-07 复审纠正）：permit 必须覆盖流的整个**消费期**。
            // run 只做 provider 解析与请求准备，并立即返回 Stream 对象——真正的消费发生在
            // 本函数返回之后（Stream 惰性）。原先用 Effect.ensuring 包住 run，permit 在流
            // 开始消费前就归还，并发上限形同虚设（10 个子代理可同时开 10 条流），
            // 与 llm-timeout.ts 自述要防的场景正相反。
            // 改用 acquireRelease 把归还挂到本流的 scope 上：外层 Stream.scoped 的 scope
            // 在流消费完 / 被中断时才关闭，permit 因此覆盖到消费结束——与上面
            // AbortController 用的是同一机制，两者生命周期自此一致。
            const start = Date.now()
            // P1-6：并发许可等待超时不应让整条流失败。
            // 原实现 30s 拿不到 permit 就 fail —— 多子代理并发时排队稍久即报错，
            // 用户看到的是「子任务莫名失败」。改为：等待上限 120s；即便超时也放行
            // （记告警），宁可短暂超出并发上限，也不让任务因排队而失败。
            // permit 仍挂在本流 scope 上（addFinalizer 与 acquireRelease 等价），
            // 消费结束才归还；未真正拿到时不 release，避免信号量计数错乱。
            const acquired = yield* semaphore.take(1).pipe(
              Effect.timeout("120 seconds"),
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            )
            if (acquired) {
              yield* Effect.addFinalizer(() => semaphore.release(1))
            } else {
              yield* Effect.logWarning("llm concurrency permit wait timed out; proceeding without permit", {
                "session.id": input.sessionID,
                waitMs: Date.now() - start,
              })
            }
            const waitMs = Date.now() - start
            if (waitMs > 200) {
              yield* Effect.logDebug("llm stream waited for concurrency permit", {
                "session.id": input.sessionID,
                waitMs,
              })
            }
            const result = yield* run({ ...input, abort: ctrl.signal })

            if (result.type === "native") return result.stream

            // Adapter seam: both runtimes expose the same LLMEvent stream. Native
            // already returns one; AI SDK streams are converted here.
            const state = LLMAISDK.adapterState()
            const converted = Stream.fromAsyncIterable(result.result.fullStream, (e) =>
              e instanceof Error ? e : new Error(String(e)),
            ).pipe(
              Stream.mapEffect((event) => LLMAISDK.toLLMEvents(state, event)),
              Stream.flatMap((events) => Stream.fromIterable(events)),
            )
            // 首 token 时延打点包在最外层：覆盖 permit 等待 + 首事件到达的完整耗时
            return withFirstTokenLatency(
              streamWithIdleTimeout(
                // First-event timeout fails fast when the provider accepts the
                // connection but never responds; the idle timeout (reset on every
                // event) stays the guard for mid-stream stalls.
                withFirstEventTimeout(converted, resolveFirstTokenTimeout(cfg)),
                resolveStreamIdleTimeout(cfg),
              ),
              {
                startedAt: ttftStartedAt,
                onSlow: (ttftMs) =>
                  Effect.logDebug("llm first-token latency is slow", {
                    "session.id": input.sessionID,
                    ttftMs,
                  }),
              },
            )
          }),
        ),
      )

    return Service.of({ stream })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: live,
  deps: [
    Auth.node,
    Config.node,
    Provider.node,
    Plugin.node,
    Permission.node,
    EventV2Bridge.node,
    llmClient,
    RuntimeFlags.node,
  ],
})

export * as LLM from "./llm"
