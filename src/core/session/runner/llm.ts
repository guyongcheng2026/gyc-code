import {
  LLM,
  LLMClient,
  LLMError,
  LLMEvent,
  Message,
  SystemPart,
  isContextOverflowFailure,
  type ProviderErrorEvent,
} from "@gyccode/llm"
import { logWarn } from "@core/observability/log-error"
import { Cause, DateTime, Effect, FiberSet, Layer, Option, Semaphore, Stream } from "effect"
import { eq, sql } from "drizzle-orm"
import { AgentV2 } from "../../agent"
import { Catalog } from "../../catalog"
import { Config } from "../../config"
import { quotaAlerts, quotaWindow, type QuotaAlert, type QuotaUsage } from "../../config/quota-alert"
import { Database } from "../../database/database"
import { EventV2 } from "../../event"
import { Location } from "../../location"
import { ModelV2 } from "../../model"
import { PermissionV2 } from "../../permission"
import { ProviderV2 } from "../../provider"
import { QuestionV2 } from "../../question"
import { SystemContext } from "../../system-context/index"
import { SystemContextRegistry } from "../../system-context/registry"
import { SkillGuidance } from "../../skill/guidance"
import { ReferenceGuidance } from "../../reference/guidance"
import { ToolRegistry } from "../../tool/registry"
import { ToolOutputStore } from "../../tool-output-store"
import { buildExecutionReport, formatExecutionReport } from "../execution-report"
import { SessionContextEpoch } from "../context-epoch"
import { SessionCompaction } from "../compaction"
import { SessionEvent } from "../event"
import { SessionHistory } from "../history"
import { SessionInput } from "../input"
import { SessionSchema } from "../schema"
import { CostLedgerTable, SessionTable } from "../sql"
import { SessionStore } from "../store"
import { type RunError, Service } from "./index"
import { SessionRunnerModel } from "./model"
import { createLLMEventPublisher } from "./publish-llm-event"
import { toLLMMessages } from "./to-llm-message"
import { AttachmentStore } from "../../attachment-store"
import { MAX_STEPS_PROMPT } from "./max-steps"
import { Snapshot } from "../../snapshot"
import { makeLocationNode } from "../../effect/app-node"
import { llmClient } from "../../effect/app-node-platform"

/**
 * Runs one durable coding-agent Session until it settles.
 *
 * Keep this as orchestration over smaller collaborators rather than rebuilding the legacy
 * `SessionPrompt` monolith. Implement the unchecked items in small reviewed slices:
 *
 * - Session ownership and controls
 *   - [x] Coordinate one local active drain per Session; explicit resumes join and prompt wakeups coalesce.
 *   - [ ] Replace local ownership with durable multi-node ownership when clustered.
 *   - [ ] Mark busy, retrying, idle, interrupted, or terminal-failure status durably.
 *   - [ ] Honor interruption and reject stale work after runtime attachment replacement.
 *   - [x] Honor optional agent step limits.
 *   - [ ] Bound provider retries and repeated identical tool calls.
 *
 * - Runtime context assembly
 *   - Track V1 runtime-context parity canonically in `specs/v2/session.md`.
 *
 * - One provider turn
 *   - [x] Translate every projected V2 Session message variant into canonical
 *     `@gyccode/llm` messages.
 *   - [ ] Resolve policy-filtered built-in, MCP, plugin, and structured-output tool definitions.
 *   - [x] Stream exactly one `llm.stream(request)` provider turn.
 *   - [x] Persist assistant text and usage events incrementally as they arrive.
 *   - [ ] Persist snapshots, patches, and retry notices incrementally as they arrive.
 *   - [x] Persist reasoning, provider errors, and tool-call events incrementally as they arrive.
 *
 * - Tool settlement and continuation
 *   - [x] Durably record each tool call before side effects begin.
 *   - [x] Authorize and execute recorded local calls through a core-owned registry hook.
 *   - [x] Persist typed success, failure, and provider-executed tool outcomes.
 *   - [x] Start each recorded local call eagerly and await all settlements before continuation.
 *   - [ ] Add scoped runtime context, progress updates, attachment normalization,
 *     plugins, and cancellation settlement.
 *   - [x] Reload projected history and start the next explicit provider turn after local tool results.
 *   - [x] Continue for durable user steering accepted during an active provider turn.
 *   - [ ] Continue for compaction or another continuation condition when required.
 *
 * - Post-run maintenance
 *   - [ ] Settle final status and expose durable output events to replayable consumers.
 *   - [ ] Coalesce streamed deltas and add covering projected-history indexes.
 *   - [ ] Update title, summaries, compaction state, and cleanup in bounded background work.
 *
 * Use `llm.stream(request)` for each provider turn. Keep tool execution and continuation here.
 * Durable continuation recovery remains a separate future slice with an explicit retry policy.
 *
 * The current slice loads V2 history, translates it, resolves a model through a core service, and persists one
 * provider turn. Registry definitions are advertised, local tool calls are settled durably, and an
 * explicit loop starts the next provider turn after local settlement. Configured agent step limits bound the loop.
 */

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    const llm = yield* LLMClient.Service
    const agents = yield* AgentV2.Service
    const tools = yield* ToolRegistry.Service
    const catalog = yield* Catalog.Service
    const models = yield* SessionRunnerModel.Service
    const store = yield* SessionStore.Service
    const location = yield* Location.Service
    const systemContext = yield* SystemContextRegistry.Service
    const skillGuidance = yield* SkillGuidance.Service
    const referenceGuidance = yield* ReferenceGuidance.Service
    const config = yield* Config.Service
    const snapshots = yield* Snapshot.Service
    const db = (yield* Database.Service).db
    const compaction = SessionCompaction.make({ events, llm, config: yield* config.entries() })
    const getSession = Effect.fn("SessionRunner.getSession")(function* (sessionID: SessionSchema.ID) {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(`Session not found: ${sessionID}`)
      return session
    })

    const getContext = Effect.fn("SessionRunner.getContext")(function* (sessionID: SessionSchema.ID) {
      return yield* store.context(sessionID)
    })
    /**
     * 崩溃恢复（fail-closed）：Tool.Called 已在副作用开始前持久化，重启后恢复路径
     * 以确定性失败结算未落定的工具调用，不重放副作用（shell/网络等非幂等操作重跑
     * 会重复执行）。幂等键即 callID：Tool.Called 记录先于副作用，结算事件按 callID
     * 去重（publish-llm-event 对重复结算 die），同一 callID 至多结算一次。
     */
    const failInterruptedTools = Effect.fn("SessionRunner.failInterruptedTools")(function* (
      sessionID: SessionSchema.ID,
    ) {
      for (const message of yield* getContext(sessionID)) {
        if (message.type !== "assistant") continue
        for (const tool of message.content) {
          if (tool.type !== "tool" || (tool.state.status !== "pending" && tool.state.status !== "running")) continue
          yield* Effect.sync(() => logWarn("core.session.runner.llm", "settling interrupted tool call", {
            sessionID,
            callID: tool.id,
            tool: tool.name,
            status: tool.state.status,
          }))
          yield* events.publish(SessionEvent.Tool.Failed, {
            sessionID,
            timestamp: yield* DateTime.now,
            assistantMessageID: message.id,
            callID: tool.id,
            error: { type: "unknown", message: "Tool execution interrupted" },
            provider: {
              executed: tool.provider?.executed === true,
              ...(tool.provider?.metadata === undefined ? {} : { metadata: tool.provider.metadata }),
            },
          })
        }
      }
    })

    const awaitToolFibers = (fibers: FiberSet.FiberSet<void, ToolOutputStore.Error>) =>
      Effect.raceFirst(FiberSet.join(fibers), FiberSet.awaitEmpty(fibers))

    // Match V1: declining a user prompt halts the loop instead of becoming model-facing tool output.
    const isUserDeclined = (cause: Cause.Cause<unknown>) =>
      cause.reasons.some(
        (reason) =>
          Cause.isDieReason(reason) &&
          (reason.defect instanceof PermissionV2.DeclinedError || reason.defect instanceof QuestionV2.RejectedError),
      )

    type TurnTransition =
      // Automatic compaction completed; rebuild the request from compacted history.
      | { readonly _tag: "ContinueAfterCompaction"; readonly step: number }
      // Overflow compaction completed; rebuild once through the path without overflow recovery.
      | { readonly _tag: "ContinueAfterOverflowCompaction"; readonly step: number }

    class TurnTransitionError extends Error {
      constructor(readonly transition: TurnTransition) {
        super()
      }
    }

    const continueAfterCompaction = (step: number) => new TurnTransitionError({ _tag: "ContinueAfterCompaction", step })
    const continueAfterOverflowCompaction = (step: number) =>
      new TurnTransitionError({ _tag: "ContinueAfterOverflowCompaction", step })

    const loadSystemContext = (agent: AgentV2.Selection) =>
      Effect.all([systemContext.load(), skillGuidance.load(agent), referenceGuidance.load()], {
        concurrency: "unbounded",
      }).pipe(Effect.map(SystemContext.combine))

    // P2-4：附件存储在 layer 构建期解析并闭包捕获，保持 runTurnAttempt 的 R 通道为 never
    const attachments = yield* AttachmentStore.Service

    const runTurnAttempt = Effect.fn("SessionRunner.runTurn")(function* (
      sessionID: SessionSchema.ID,
      promotion: SessionInput.Delivery | undefined,
      step: number,
      recoverOverflow?: typeof compaction.compactAfterOverflow,
    ) {
      const session = yield* getSession(sessionID)
      if (session.location.directory !== location.directory || session.location.workspaceID !== location.workspaceID)
        return yield* Effect.interrupt
      const agent = yield* agents.select(session.agent)
      const initialized = yield* SessionContextEpoch.initialize(db, loadSystemContext(agent), session.id)
      const toolFibers = yield* FiberSet.make<void, ToolOutputStore.Error>()
      let needsContinuation = false
      let currentStep = step
      if (promotion) {
        const cutoff = yield* EventV2.latestSequence(db, session.id)
        let promoted = 0
        if (promotion === "steer") promoted = yield* SessionInput.promoteSteers(db, events, session.id, cutoff)
        if (promotion === "queue") {
          promoted += Number(yield* SessionInput.promoteNextQueued(db, events, session.id))
          promoted += yield* SessionInput.promoteSteers(db, events, session.id, cutoff)
        }
        if (promoted > 0) currentStep = 1
      }
      const system =
        initialized ?? (yield* SessionContextEpoch.prepare(db, events, loadSystemContext(agent), session.id))
      const model = yield* models.resolve(session)
      // C-06：传整条计价档位而非 cost[0]，让 costForStep 按本步上下文规模挑长上下文档，
// 与 v1 侧 getUsage 的分档择优保持同源。
      const price = (yield* catalog.model.get(ProviderV2.ID.make(model.provider), ModelV2.ID.make(model.id)))?.cost
      const entries = yield* SessionHistory.entriesForRunner(db, session.id, system.baselineSeq)
      const context = entries.map((entry) => entry.message)
      const isLastStep = agent.info?.steps !== undefined && currentStep >= agent.info.steps
      const toolMaterialization = isLastStep ? undefined : yield* tools.materialize(agent.info?.permissions)
      const promptCacheKey = /^ses_[0-9a-f]{64}$/.test(session.id) ? session.id.slice(4) : session.id
      const request = LLM.request({
        model,
        providerOptions: { openai: { promptCacheKey } },
        system: [agent.info?.system, system.baseline]
          .filter((part): part is string => part !== undefined && part.length > 0)
          .map(SystemPart.make),
        messages: [...(yield* toLLMMessages(context, model, attachments)), ...(isLastStep ? [Message.assistant(MAX_STEPS_PROMPT)] : [])],
        tools: toolMaterialization?.definitions ?? [],
        toolChoice: isLastStep ? "none" : undefined,
      })
      if (yield* compaction.compactIfNeeded({ sessionID: session.id, entries, model, request }))
        return yield* Effect.die(continueAfterCompaction(currentStep))
      const startSnapshot = yield* snapshots.capture()
      const publisher = createLLMEventPublisher(events, {
        sessionID: session.id,
        agent: agent.id,
        model: {
          id: ModelV2.ID.make(model.id),
          providerID: ProviderV2.ID.make(model.provider),
          ...(session.model?.variant === undefined ? {} : { variant: session.model.variant }),
        },
        price,
        snapshot: startSnapshot,
      })
      const withPublication = Semaphore.makeUnsafe(1).withPermit
      const publish = (event: LLMEvent, outputPaths: ReadonlyArray<string> = []) =>
        withPublication(publisher.publish(event, outputPaths))
      let overflowFailure: ProviderErrorEvent | undefined
      const providerStream = llm.stream(request).pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (overflowFailure || publisher.hasProviderError()) return
            if (LLMEvent.is.providerError(event)) {
              if (isContextOverflowFailure(event) && !publisher.hasAssistantStarted()) {
                overflowFailure = event
                return
              }
            }
            yield* publish(event)
            if (event.type !== "tool-call" || event.providerExecuted) return
            if (!toolMaterialization) {
              yield* withPublication(publisher.failUnsettledTools("Tools are disabled after the maximum agent steps"))
              return
            }
            needsContinuation = true
            const assistantMessageID = yield* publisher.assistantMessageID(event.id)
            yield* Effect.uninterruptibleMask((restore) =>
              restore(
                toolMaterialization.settle({
                  sessionID: session.id,
                  agent: agent.id,
                  assistantMessageID,
                  call: event,
                }),
              ).pipe(
                Effect.flatMap((settlement) =>
                  publish(
                    LLMEvent.toolResult({
                      id: event.id,
                      name: event.name,
                      result: settlement.result,
                      output: settlement.output,
                    }),
                    settlement.outputPaths ?? [],
                  ),
                ),
              ),
            ).pipe(FiberSet.run(toolFibers))
          }),
        ),
        Effect.ensuring(withPublication(publisher.flush())),
      )

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const stream = yield* restore(providerStream).pipe(Effect.exit)
          const failure =
            stream._tag === "Failure" ? Option.getOrUndefined(Cause.findErrorOption(stream.cause)) : undefined
          if (
            recoverOverflow &&
            !publisher.hasAssistantStarted() &&
            isContextOverflowFailure(overflowFailure ?? failure) &&
            (yield* restore(recoverOverflow({ sessionID: session.id, entries, model, request })))
          )
            return yield* Effect.die(continueAfterOverflowCompaction(currentStep))
          if (overflowFailure) yield* publish(overflowFailure)
          const llmFailure = failure instanceof LLMError ? failure : undefined
          if (llmFailure && !publisher.hasProviderError()) {
            yield* withPublication(publisher.failUnsettledTools("Provider did not return a tool result", true))
            yield* withPublication(publisher.failAssistant(llmFailure.reason.message))
          }
          if (stream._tag === "Failure" && Cause.hasInterrupts(stream.cause)) yield* FiberSet.clear(toolFibers)
          const settled = yield* restore(awaitToolFibers(toolFibers)).pipe(Effect.exit)
          if (settled._tag === "Failure" && isUserDeclined(settled.cause)) {
            yield* FiberSet.clear(toolFibers)
            yield* withPublication(publisher.failUnsettledTools("Tool execution interrupted"))
            return yield* Effect.interrupt
          }
          if (
            (stream._tag === "Failure" && Cause.hasInterrupts(stream.cause)) ||
            (settled._tag === "Failure" && Cause.hasInterrupts(settled.cause))
          ) {
            yield* FiberSet.clear(toolFibers)
            yield* withPublication(publisher.failUnsettledTools("Tool execution interrupted"))
            if (publisher.hasActiveAssistant())
              yield* withPublication(publisher.failAssistant("Provider turn interrupted"))
          }
          if (settled._tag === "Failure" && !Cause.hasInterrupts(settled.cause)) {
            const failure = Cause.squash(settled.cause)
            const message = failure instanceof Error ? failure.message : String(failure)
            yield* withPublication(publisher.failUnsettledTools(`Tool execution failed: ${message}`))
          }
          const stepSettlement = publisher.stepSettlement()
          if (stepSettlement && !publisher.hasProviderError()) {
            const endSnapshot = yield* snapshots.capture()
            const files =
              startSnapshot && endSnapshot
                ? yield* snapshots
                    .files({ from: startSnapshot, to: endSnapshot })
                    .pipe(Effect.catch(() => Effect.succeed(undefined)))
                : undefined
            yield* withPublication(
              events.publish(SessionEvent.Step.Ended, {
                sessionID: session.id,
                timestamp: yield* DateTime.now,
                assistantMessageID: yield* publisher.startAssistant(),
                finish: stepSettlement.finish,
                cost: stepSettlement.cost,
                tokens: stepSettlement.tokens,
                snapshot: endSnapshot,
                files,
              }),
            )
            // Token budget enforcement: check configured limits and emit warnings
            const configEntries = yield* config.entries()
            const budgetConfig = Config.latest(configEntries, "token_budget")
            if (budgetConfig) {
              const session = yield* getSession(sessionID)
              const alertThreshold = budgetConfig.alert_threshold ?? 0.8
              // Check session cost budget
              if (budgetConfig.session_cost_usd !== undefined && session.cost > 0) {
                const costPct = session.cost / budgetConfig.session_cost_usd
                if (costPct >= 1) {
                  yield* withPublication(
                    events.publish(SessionEvent.Budget.Warning, {
                      sessionID: session.id,
                      timestamp: yield* DateTime.now,
                      kind: "cost",
                      current: session.cost,
                      limit: budgetConfig.session_cost_usd,
                      message: `Session cost $${session.cost.toFixed(4)} exceeded budget $${budgetConfig.session_cost_usd.toFixed(4)}`,
                    }),
                  )
                } else if (costPct >= alertThreshold) {
                  yield* withPublication(
                    events.publish(SessionEvent.Budget.Warning, {
                      sessionID: session.id,
                      timestamp: yield* DateTime.now,
                      kind: "cost",
                      current: session.cost,
                      limit: budgetConfig.session_cost_usd,
                      message: `Session cost $${session.cost.toFixed(4)} approaching budget $${budgetConfig.session_cost_usd.toFixed(4)} (${Math.round(costPct * 100)}%)`,
                    }),
                  )
                }
              }
              // Check session token budget
              if (budgetConfig.session_tokens_total !== undefined) {
                const totalTokens = session.tokens.input + session.tokens.output + session.tokens.reasoning
                const tokenPct = totalTokens / budgetConfig.session_tokens_total
                if (tokenPct >= 1) {
                  yield* withPublication(
                    events.publish(SessionEvent.Budget.Warning, {
                      sessionID: session.id,
                      timestamp: yield* DateTime.now,
                      kind: "tokens",
                      current: totalTokens,
                      limit: budgetConfig.session_tokens_total,
                      message: `Session tokens ${totalTokens.toLocaleString()} exceeded budget ${budgetConfig.session_tokens_total.toLocaleString()}`,
                    }),
                  )
                } else if (tokenPct >= alertThreshold) {
                  yield* withPublication(
                    events.publish(SessionEvent.Budget.Warning, {
                      sessionID: session.id,
                      timestamp: yield* DateTime.now,
                      kind: "tokens",
                      current: totalTokens,
                      limit: budgetConfig.session_tokens_total,
                      message: `Session tokens ${totalTokens.toLocaleString()} approaching budget ${budgetConfig.session_tokens_total.toLocaleString()} (${Math.round(tokenPct * 100)}%)`,
                    }),
                  )
                }
              }
              // Check step output token budget
              // A-28-1：只发布告警，不中断本轮。此前 config.ts 把这个字段描述为
              // "forced stop"，与实现不符 —— 已改为如实描述告警语义。真正的硬上限
              // 由请求侧的 maxOutputTokens 承担，超限会让 provider 直接拒绝。
              if (budgetConfig.step_output_tokens !== undefined && stepSettlement.tokens.output > budgetConfig.step_output_tokens) {
                yield* withPublication(
                  events.publish(SessionEvent.Budget.Warning, {
                    sessionID: session.id,
                    timestamp: yield* DateTime.now,
                    kind: "output_tokens",
                    current: stepSettlement.tokens.output,
                    limit: budgetConfig.step_output_tokens,
                    message: `Step output tokens ${stepSettlement.tokens.output.toLocaleString()} exceeded limit ${budgetConfig.step_output_tokens.toLocaleString()}`,
                  }),
                )
              }
              // 跨维度累计告警（G-28-4）：按项目、按时间窗口的累计额度。
              // 聚合口径复用 cost_ledger 流水（append-only，不存在父子重复计数问题）
              // 并 join session 取 project_id；未配置任何跨维度额度时 quotaAlerts 返回空数组，
              // 此时既不查库也不追加 payload 字段，对既有行为零影响。
              const quotaAlertsEnabled =
                budgetConfig.project_cost_usd !== undefined ||
                budgetConfig.project_tokens_total !== undefined ||
                budgetConfig.window_cost_usd !== undefined ||
                budgetConfig.window_tokens_total !== undefined
              let quotaAlertsPayload: readonly QuotaAlert[] = []
              if (quotaAlertsEnabled) {
                const range = quotaWindow(budgetConfig.quota_window, Date.now())
                const rows: ReadonlyArray<{
                  project: string
                  cost: number
                  tokens: number
                  windowCost: number
                  windowTokens: number
                }> = yield* db
                  .select({
                    project: SessionTable.project_id,
                    cost: sql<number>`coalesce(sum(${CostLedgerTable.cost_usd}), 0)`.as("cost"),
                    tokens: sql<number>`coalesce(sum(${CostLedgerTable.tokens_input} + ${CostLedgerTable.tokens_output} + ${CostLedgerTable.tokens_reasoning}), 0)`.as("tokens"),
                    windowCost: sql<number>`coalesce(sum(case when ${CostLedgerTable.time_created} >= ${range.start} then ${CostLedgerTable.cost_usd} else 0 end), 0)`.as("windowCost"),
                    windowTokens: sql<number>`coalesce(sum(case when ${CostLedgerTable.time_created} >= ${range.start} then ${CostLedgerTable.tokens_input} + ${CostLedgerTable.tokens_output} + ${CostLedgerTable.tokens_reasoning} else 0 end), 0)`.as("windowTokens"),
                  })
                  .from(SessionTable)
                  .innerJoin(CostLedgerTable, eq(CostLedgerTable.session_id, SessionTable.id))
                  .groupBy(SessionTable.project_id)
                  .execute()
                  .pipe(Effect.catch(() => Effect.succeed([] as never)))
                const usages: ReadonlyArray<QuotaUsage> = rows.map((row) => ({
                  project: String(row.project),
                  cost: Number(row.cost),
                  tokens: Number(row.tokens),
                  windowCost: Number(row.windowCost),
                  windowTokens: Number(row.windowTokens),
                }))
                quotaAlertsPayload = quotaAlerts({ budget: budgetConfig, usages })
              }
              // Cost alert webhook: fire-and-forget HTTP POST to configured URL
              if (budgetConfig.webhook_url) {
                const payload = JSON.stringify({
                  type: "budget_warning",
                  session_id: session.id,
                  cost: session.cost,
                  tokens: session.tokens,
                  model: { provider: model.provider, id: model.id },
                  timestamp: Date.now(),
                  ...(quotaAlertsPayload.length > 0 ? { quota_alerts: quotaAlertsPayload } : {}),
                })
                const headers: Record<string, string> = {
                  "Content-Type": "application/json",
                  ...budgetConfig.webhook_headers,
                }
                Effect.tryPromise(() =>
                  fetch(budgetConfig.webhook_url!, {
                    method: "POST",
                    headers,
                    body: payload,
                    signal: AbortSignal.timeout(5000),
                  }),
                ).pipe(Effect.catch(() => Effect.void)).pipe(Effect.forkScoped)
              }
            }
          }
          if (publisher.hasProviderError())
            yield* withPublication(publisher.failUnsettledTools("Tool execution interrupted"))
          if (stream._tag === "Success" && !publisher.hasProviderError())
            yield* withPublication(publisher.failUnsettledTools("Provider did not return a tool result", true))
          if (stream._tag === "Failure") return yield* Effect.failCause(stream.cause)
          if (settled._tag === "Failure" && Cause.hasInterrupts(settled.cause))
            return yield* Effect.failCause(settled.cause)
          // 执行报告（R-5）：纯上报，不改变本行 return 的控制流语义。
          // 终止原因、成本与 token 均为只读汇总，缺字段由 buildExecutionReport 兜底。
          yield* Effect.logInfo(
            "session execution report",
            formatExecutionReport(
              buildExecutionReport({
                steps: currentStep,
                maxSteps: agent.info?.steps,
                needsContinuation: !publisher.hasProviderError() && needsContinuation,
                providerError: publisher.hasProviderError(),
                usage: {
                  cost: session.cost,
                  tokens: session.tokens,
                },
              }),
            ),
          )
          return { needsContinuation: !publisher.hasProviderError() && needsContinuation, step: currentStep }
        }),
      )
    }, Effect.scoped)
    type RunTurn = (
      sessionID: SessionSchema.ID,
      promotion: SessionInput.Delivery | undefined,
      step: number,
    ) => Effect.Effect<{ readonly needsContinuation: boolean; readonly step: number }, RunError>

    const runAfterOverflowCompaction: RunTurn = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, promotion: SessionInput.Delivery | undefined, step: number) {
      return yield* runTurnAttempt(sessionID, promotion, step).pipe(
        Effect.catchDefect(
          Effect.fnUntraced(function* (defect) {
            if (!(defect instanceof TurnTransitionError)) return yield* Effect.die(defect)
            if (defect.transition._tag === "ContinueAfterOverflowCompaction")
              return yield* Effect.die("Post-compaction provider attempt cannot recover another overflow")
            yield* Effect.yieldNow
            return yield* runAfterOverflowCompaction(sessionID, undefined, defect.transition.step)
          }),
        ),
      )
    })

    const runTurn: RunTurn = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, promotion: SessionInput.Delivery | undefined, step: number) {
      return yield* runTurnAttempt(sessionID, promotion, step, compaction.compactAfterOverflow).pipe(
        Effect.catchDefect(
          Effect.fnUntraced(function* (defect) {
            if (!(defect instanceof TurnTransitionError)) return yield* Effect.die(defect)
            yield* Effect.yieldNow
            if (defect.transition._tag === "ContinueAfterOverflowCompaction")
              return yield* runAfterOverflowCompaction(sessionID, undefined, defect.transition.step)
            return yield* runTurn(sessionID, undefined, defect.transition.step)
          }),
        ),
      )
    })

    const run = Effect.fn("SessionRunner.run")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly force: boolean
    }) {
      const hasSteer = yield* SessionInput.hasPending(db, input.sessionID, "steer")
      const hasQueue = hasSteer ? false : yield* SessionInput.hasPending(db, input.sessionID, "queue")
      if (!input.force && !hasSteer && !hasQueue) return
      yield* failInterruptedTools(input.sessionID)
      let promotion: SessionInput.Delivery | undefined = hasSteer ? "steer" : hasQueue ? "queue" : undefined
      let shouldRun = input.force || hasSteer || hasQueue
      while (shouldRun) {
        let needsContinuation = true
        let step = 1
        while (needsContinuation) {
          const result = yield* runTurn(input.sessionID, promotion, step)
          needsContinuation = result.needsContinuation
          step = result.step + 1
          promotion = "steer"
          if (!needsContinuation) needsContinuation = yield* SessionInput.hasPending(db, input.sessionID, "steer")
        }
        shouldRun = yield* SessionInput.hasPending(db, input.sessionID, "queue")
        promotion = shouldRun ? "queue" : undefined
      }
    })

    return Service.of({
      run,
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    EventV2.node,
    Catalog.node,
    llmClient,
    AgentV2.node,
    ToolRegistry.node,
    SessionRunnerModel.node,
    SessionStore.node,
    Location.node,
    SystemContextRegistry.node,
    SkillGuidance.node,
    ReferenceGuidance.node,
    Config.node,
    Snapshot.node,
    Database.node,
    AttachmentStore.node,
  ],
})
