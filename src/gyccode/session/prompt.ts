import { LayerNode } from "@gyccode/core/effect/layer-node"
import { decodeSubprocessStream } from "@gyccode/core/util/text-encoding"
import { base64Size as mcpResourceBase64Size, formatBytes as formatMcpResourceBytes } from "./resource-format"
import { PermissionV1 } from "@gyccode/core/v1/permission"
import path from "path"
import { SessionV1 } from "@gyccode/core/v1/session"
import os from "os"
import { SessionID, MessageID, PartID } from "./schema"
import { MessageV2 } from "./message-v2"
import { SessionRevert } from "./revert"
import { Session } from "./session"
import { Agent } from "../agent/agent"
import { Provider } from "@/provider/provider"

import { type Tool as AITool, tool, jsonSchema } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { SessionCompaction } from "./compaction"
import { SystemPrompt } from "./system"
import { Instruction } from "./instruction"
import { Goal } from "./goal"
import { Plugin } from "../plugin"
import { Snapshot } from "@/snapshot"
import { MAX_STEPS_PROMPT } from "@gyccode/core/session/runner/max-steps"
import { ToolRegistry } from "@/tool/registry"
import { MCP } from "../mcp"
import { LSP } from "@/lsp/lsp"
import { ulid } from "ulid"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@gyccode/core/cross-spawn-spawner"
import * as Stream from "effect/Stream"
import { Command } from "../command"
import { pathToFileURL, fileURLToPath } from "url"
import { Config } from "@/config/config"
import { ConfigMarkdown } from "@/config/markdown"
import { SessionSummary } from "./summary"
import { NamedError } from "@gyccode/core/util/error"
import { SessionProcessor } from "./processor"
import { Tool } from "@/tool/tool"
import { Permission } from "@/permission"
import { SessionStatus } from "./status"
import { LLM } from "./llm"
import { Shell } from "@gyccode/core/shell"
import { ShellID } from "@/tool/shell/id"
import { FSUtil } from "@gyccode/core/fs-util"
import { Truncate } from "@/tool/truncate"
import { readVerificationEvidence } from "../verify/evidence"
import {
  buildVerificationNudge,
  extractChangedPaths,
  shouldNudgeVerification,
  verifyOnStopEnabled,
} from "../verify/stop-guard"
import { Image } from "@/image/image"
import { decodeDataUrl } from "@/util/data-url"
import { Process } from "@/util/process"
import { Cause, Effect, Exit, Latch, Layer, Option, Scope, Context, Schema, Types } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import { SessionRunState } from "./run-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@gyccode/core/database/database"
import { ModelV2 } from "@gyccode/core/model"
import { ProviderV2 } from "@gyccode/core/provider"
import { SessionReminders } from "./reminders"
import { makeSessionRepository } from "./session-repository"
import { CronSchedulerService, CronScheduler } from "@/tool/cron"
import { SessionTools } from "./tools"
import { Hook } from "../hook/service"
import { parseTokenBudgetNL, checkTokenBudget, budgetContinuationMessage, type BudgetState } from "./token-budget"
import { readMemories, writeMemoryFile, syncMemories } from "../memory/memory-bridge"
import {
  formatExtractionPrompt,
  parseExtractionResult,
  shouldExtract,
  persistExtractedMemories,
  DEFAULT_EXTRACTION_CONFIG,
} from "../memory/extract"
import { runExtraction, memorySink, type Extractor } from "../memory/extraction-runner"
import { getMemoryProvider, type ExtractFn } from "../memory/provider"
import { maybeDream, readDreamState, writeDreamState, type DreamSynthesizer } from "../memory/dream-runner"
import { runReview } from "../learning/runner"
import { createTrigger } from "../learning/trigger"
import { make as makeSkillStore } from "../learning/skill-store"
import { gycSkillsHome } from "../learning/paths"
import { LLMEvent } from "@gyccode/llm"
import { ShardCache, hashShard } from "./prompt-shard"
import { escalateOutputMax } from "./llm/output-cap"
import { thinkingKeywordTarget, resolveThinkingVariant } from "./thinking-keywords"
import { isStalledToolOnlyStep, toolSignatures } from "./tool-stall"
import { freezeInject, injectSnapshots } from "./inject-freeze"

import "@core/observability/silence-ai-sdk"

// 记忆提取失败冷却：当 small model 未授权/不可用（如 gyccode 上的 gemini-3.6-flash 返回
// Unauthorized）时，避免每个 loop 周期重复发起注定失败的 LLM 调用并刷 ERROR 日志。
// 冷却期内跳过，冷却结束仍会重试，瞬态故障可自愈。
const MEMORY_EXTRACTION_COOLDOWN_MS = 10 * 60 * 1000
const extractionCooldowns = new Map<string, number>()
// 注入快照（date/记忆/画像首轮定型冻结，见 inject-freeze.ts）：模块级 Map 随
// freezeInject 导出，此处仅引用——实时重算（换话题重检索、跨天、画像更新）会
// 改变第一条 user 字节并折断 CH 前缀。

// P1 修复：清理过期条目，释放内存
const cleanupExpiredCooldowns = () => {
  const now = Date.now()
  for (const [key, expiry] of extractionCooldowns.entries()) {
    if (now >= expiry) extractionCooldowns.delete(key)
  }
}

const recordExtractionFailure = (sessionID: string) => {
  cleanupExpiredCooldowns() // P1 修复：每次写入前清理过期条目
  if (extractionCooldowns.size >= 1000) {
    const oldest = extractionCooldowns.keys().next().value
    if (oldest !== undefined) extractionCooldowns.delete(oldest)
  }
  extractionCooldowns.set(sessionID, Date.now() + MEMORY_EXTRACTION_COOLDOWN_MS)
}

const decodeMessageInfo = Schema.decodeUnknownExit(SessionV1.Info)
const decodeMessagePart = Schema.decodeUnknownExit(SessionV1.Part)
/** 子代理未显式配置 steps 时的默认步数上限，防止无限空转。 */
const SUBAGENT_MAX_STEPS = 20
/** 主 agent 默认步数上限（默认），0 表示不限制。子代理另有 20 步的更紧上限。 */
const MAX_STEPS = 200
/** 连续空转步数上限（默认），工具失败/被拒或与历史完全重复时快速失败；0 表示关闭。 */
const MAX_CONSECUTIVE_TOOL_ONLY_STEPS = 10
/** 重复工具判定保留的历史轮数。 */
const TOOL_REPEAT_HISTORY_ROUNDS = 20
const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024
const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

/** Prompt shard cache for static/semi-static/dynamic tiers */
const shardCache = new ShardCache()

function buildStaticPrompt(skills: string | undefined): string {
  const content = skills ?? ""
  const h = hashShard(content)
  const cached = shardCache.get("static")
  if (cached?.hash === h) return cached.content
  const shard = { tier: "static" as const, content, hash: h }
  shardCache.set(shard)
  return content
}

function buildSemiStaticPrompt(env: string[], mcpInstructions: string | undefined): string[] {
  // Semi-static tier joins the shard cache (alongside static): within a session
  // the working directory / project references / MCP instructions rarely change,
  // so caching the assembled segment (keyed by content hash) avoids re-joining
  // the array on every request and keeps prompt-cache prefix bytes stable until
  // an actual change occurs. `clearPromptCache()` invalidates this tier when env
  // or MCP instructions change.
  const content = [...env, ...(mcpInstructions ? [mcpInstructions] : [])]
  const joined = content.join("\n")
  const h = hashShard(joined)
  const cached = shardCache.get("semi")
  if (cached?.hash === h) return cached.segments ?? []
  const shard = { tier: "semi" as const, content: joined, hash: h, segments: content }
  shardCache.set(shard)
  return content
}

function buildDynamicPrompt(instructions: string[]): string[] {
  // Dynamic tier joins the shard cache (alongside static/semi): instructions
  // change per turn, but caching the assembled segment (keyed by content hash)
  // keeps prompt-cache prefix bytes stable until an actual change occurs and
  // avoids re-joining the array on every request.
  const content = instructions
  const joined = content.join("\n")
  const h = hashShard(joined)
  const cached = shardCache.get("dynamic")
  if (cached?.hash === h) return cached.segments ?? []
  const shard = { tier: "dynamic" as const, content: joined, hash: h, segments: content }
  shardCache.set(shard)
  return content
}

export function clearPromptCache(): void {
  shardCache.invalidate("semi")
}

export function invalidateAllPromptCache(): void {
  shardCache.invalidate()
}

function isOrphanedInterruptedTool(part: SessionV1.ToolPart) {
  // cleanup() marks abandoned tool_use blocks this way after retries/aborts.
  // They are not pending work and must not trigger an assistant-prefill request.
  return part.state.status === "error" && part.state.metadata?.interrupted === true
}

export interface Interface {
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly prompt: (input: PromptInput) => Effect.Effect<SessionV1.WithParts, Image.Error>
  readonly loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts>
  readonly shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError>
  readonly command: (input: CommandInput) => Effect.Effect<SessionV1.WithParts, Image.Error>
  readonly resolvePromptParts: (template: string) => Effect.Effect<PromptInput["parts"]>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/SessionPrompt") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const status = yield* SessionStatus.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const processor = yield* SessionProcessor.Service
    const compaction = yield* SessionCompaction.Service
    const plugin = yield* Plugin.Service
    const commands = yield* Command.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const fsys = yield* FSUtil.Service
    const mcp = yield* MCP.Service
    const lsp = yield* LSP.Service
    const registry = yield* ToolRegistry.Service
    const truncate = yield* Truncate.Service
    const image = yield* Image.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const scope = yield* Scope.Scope
    const instruction = yield* Instruction.Service
    const state = yield* SessionRunState.Service
    const revert = yield* SessionRevert.Service
    const summary = yield* SessionSummary.Service
    const sys = yield* SystemPrompt.Service
    const llm = yield* LLM.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const hook = yield* Hook.Service
    const database = yield* Database.Service
    const { db } = database
    const snapshot = yield* Snapshot.Service

    // Per-session stop-condition goal: an independent low-temperature judge
    // reads the transcript and decides whether the active goal is met. Wired
    // lazily so the judge resolves the session's current model at call time.
    const goal = Goal.make({
      events,
      judge: ({ sessionID, condition, msgs }) =>
        Effect.gen(function* () {
          const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
          if (!session.model) return yield* Effect.die(new Error(`Session ${sessionID} has no model`))
          const model = yield* getModel(session.model.providerID, session.model.id, sessionID, false).pipe(
            Effect.orDie,
          )
          const language = yield* provider.getLanguage(model).pipe(Effect.orDie)
          const messages = yield* MessageV2.toModelMessagesEffect(msgs, model)
          return yield* Goal.judge({ condition, messages, model: language })
        }),
      readTranscript: async (sessionID) =>
        Effect.runPromise(
          sessions
            .messages({ sessionID, limit: 200 })
            .pipe(Effect.orDie, Effect.map((list) => list.map((item) => item as SessionV1.WithParts))),
        ),
    })
    const ops = Effect.fn("SessionPrompt.ops")(function* () {
      return {
        cancel: (sessionID: SessionID) => cancel(sessionID),
        resolvePromptParts: (template: string) => resolvePromptParts(template),
        // 任务工具约定 prompt 失败通道为 never：这里统一转成 defect（保留原始 cause 便于定位），
        // 用 Effect.fail 会让 E 退化为 unknown，进而污染整条 TaskPromptOps 的返回类型。
        prompt: (input: PromptInput) => prompt(input).pipe(Effect.catchCause((cause) => Effect.die(Cause.squash(cause)))),
      } satisfies TaskPromptOps
    })

    const cancel = Effect.fn("SessionPrompt.cancel")(function* (sessionID: SessionID) {
      yield* Effect.logInfo("cancel", { "session.id": sessionID })
      yield* state.cancel(sessionID)
    })

    const resolvePromptParts = Effect.fn("SessionPrompt.resolvePromptParts")(function* (template: string) {
      const ctx = yield* InstanceState.context
      const parts: Types.DeepMutable<PromptInput["parts"]> = [{ type: "text", text: template }]
      const files = ConfigMarkdown.files(template)
      const seen = new Set<string>()
      yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (match) {
          const name = match[1]
          if (!name) return
          if (seen.has(name)) return
          seen.add(name)

          const filepath = name.startsWith("~/")
            ? path.join(os.homedir(), name.slice(2))
            : path.resolve(ctx.worktree, name)

          const info = yield* fsys.stat(filepath).pipe(Effect.option)
          if (Option.isNone(info)) {
            const found = yield* agents.get(name)
            if (found) parts.push({ type: "agent", name: found.name })
            return
          }
          const stat = info.value
          parts.push({
            type: "file",
            url: pathToFileURL(filepath).href,
            filename: name,
            mime: stat.type === "Directory" ? "application/x-directory" : "text/plain",
          })
        }),
        { concurrency: "unbounded", discard: true },
      )
      return parts
    })

    const title = Effect.fn("SessionPrompt.ensureTitle")(function* (input: {
      session: Session.Info
      history: SessionV1.WithParts[]
      providerID: ProviderV2.ID
      modelID: ModelV2.ID
    }) {
      if (input.session.parentID) return
      if (!Session.isDefaultTitle(input.session.title)) return

      const real = (m: SessionV1.WithParts) =>
        m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic)
      const idx = input.history.findIndex(real)
      if (idx === -1) return
      if (input.history.filter(real).length !== 1) return

      const context = input.history.slice(0, idx + 1)
      const firstUser = context[idx]
      if (!firstUser || firstUser.info.role !== "user") return
      const firstInfo = firstUser.info

      const subtasks = firstUser.parts.filter((p): p is SessionV1.SubtaskPart => p.type === "subtask")
      const onlySubtasks = subtasks.length > 0 && firstUser.parts.every((p) => p.type === "subtask")

      const ag = yield* agents.get("title")
      if (!ag) return
      const mdl = ag.model
        ? yield* provider.getModel(ag.model.providerID, ag.model.modelID)
        : ((yield* provider.getSmallModel(input.providerID)) ??
          (yield* provider.getModel(input.providerID, input.modelID)))
      const msgs = onlySubtasks
        ? [{ role: "user" as const, content: subtasks.map((p) => p.prompt).join("\n") }]
        : yield* MessageV2.toModelMessagesEffect(context, mdl)
      const text = yield* llm
        .stream({
          agent: ag,
          user: firstInfo,
          system: [],
          small: true,
          tools: {},
          model: mdl,
          sessionID: input.session.id,
          retries: 2,
          messages: [{ role: "user", content: "Generate a title for this conversation:\n" }, ...msgs],
        })
        .pipe(
          Stream.filter(LLMEvent.is.textDelta),
          Stream.map((e) => e.text),
          Stream.mkString,
          Effect.orDie,
        )
      const cleaned = text
        .replace(/<think>[\s\S]*?<\/think>\s*/g, "")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (!cleaned) return
      const t = cleaned.length > 100 ? cleaned.substring(0, 97) + "..." : cleaned
      yield* sessions
        .setTitle({ sessionID: input.session.id, title: t })
        .pipe(Effect.catchCause((cause) => Effect.logError("failed to generate title", { error: Cause.squash(cause) })))
    })

    const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (input: {
      task: SessionV1.SubtaskPart
      model: Provider.Model
      lastUser: SessionV1.User
      sessionID: SessionID
      session: Session.Info
      msgs: SessionV1.WithParts[]
    }) {
      const { task, model, lastUser, sessionID, session, msgs } = input
      const ctx = yield* InstanceState.context
      const promptOps = yield* ops()
      const { task: taskTool } = yield* registry.named()
      // 子任务可以显式指定模型：该模型同样可能已下线。取不到就退回父会话已解析出的
      // 模型，不让「任务工具指定了一个消失的模型」把整轮 prompt 打成 500。
      const requestedModel = task.model
      const taskModel = requestedModel
        ? yield* getModel(requestedModel.providerID, requestedModel.modelID, sessionID, false).pipe(
            Effect.catchCause(() =>
              Effect.logWarning("subtask model missing; using session model", {
                "session.id": sessionID,
                requested: `${requestedModel.providerID}/${requestedModel.modelID}`,
              }).pipe(Effect.as(model)),
            ),
          )
        : model
      const assistantMessage: SessionV1.Assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: lastUser.id,
        sessionID,
        mode: task.agent,
        agent: task.agent,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: taskModel.id,
        providerID: taskModel.providerID,
        time: { created: Date.now() },
      })
      let part: SessionV1.ToolPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantMessage.id,
        sessionID: assistantMessage.sessionID,
        type: "tool",
        callID: ulid(),
        tool: TaskTool.id,
        state: {
          status: "running",
          input: {
            prompt: task.prompt,
            description: task.description,
            subagent_type: task.agent,
            command: task.command,
          },
          time: { start: Date.now() },
        },
      })
      const taskArgs = {
        prompt: task.prompt,
        description: task.description,
        subagent_type: task.agent,
        command: task.command,
      }
      yield* plugin.trigger(
        "tool.execute.before",
        { tool: TaskTool.id, sessionID, callID: part.id },
        { args: taskArgs },
      )

      const taskAgent = yield* agents.get(task.agent)
      if (!taskAgent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${task.agent}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
        throw error
      }

      let error: Error | undefined
      const taskAbort = new AbortController()
      const result = yield* taskTool
        .execute(taskArgs, {
          agent: task.agent,
          messageID: assistantMessage.id,
          sessionID,
          abort: taskAbort.signal,
          callID: part.callID,
          extra: { bypassAgentCheck: true, promptOps },
          messages: msgs,
          metadata: (val: { title?: string; metadata?: Record<string, unknown> }) =>
            Effect.gen(function* () {
              part = yield* sessions.updatePart({
                ...part,
                type: "tool",
                state: { ...part.state, ...val },
              } satisfies SessionV1.ToolPart)
            }),
          ask: (req: Omit<PermissionV1.AskInput, "sessionID" | "ruleset">) =>
            permission
              .ask({
                ...req,
                sessionID,
                ruleset: Permission.merge(taskAgent.permission, session.permission ?? []),
              })
              .pipe(Effect.orDie),
        })
        .pipe(
          Effect.catchCause((cause) => {
            const defect = Cause.squash(cause)
            error = defect instanceof Error ? defect : new Error(String(defect))
            return Effect.logError("subtask execution failed", {
              error,
              agent: task.agent,
              description: task.description,
            }).pipe(Effect.as(undefined))
          }),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              taskAbort.abort()
              assistantMessage.finish = "tool-calls"
              assistantMessage.time.completed = Date.now()
              yield* sessions.updateMessage(assistantMessage)
              if (part.state.status === "running") {
                yield* sessions.updatePart({
                  ...part,
                  state: {
                    status: "error",
                    error: "Cancelled",
                    time: { start: part.state.time.start, end: Date.now() },
                    metadata: part.state.metadata,
                    input: part.state.input,
                  },
                } satisfies SessionV1.ToolPart)
              }
            }),
          ),
        )

      const attachments = result?.attachments?.map((attachment) => ({
        ...attachment,
        id: PartID.ascending(),
        sessionID,
        messageID: assistantMessage.id,
      }))

      yield* plugin.trigger(
        "tool.execute.after",
        { tool: TaskTool.id, sessionID, callID: part.id, args: taskArgs },
        result,
      )

      assistantMessage.finish = "tool-calls"
      assistantMessage.time.completed = Date.now()
      yield* sessions.updateMessage(assistantMessage)

      if (result && part.state.status === "running") {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "completed",
            input: part.state.input,
            title: result.title,
            metadata: result.metadata,
            output: result.output,
            attachments,
            time: { ...part.state.time, end: Date.now() },
          },
        } satisfies SessionV1.ToolPart)
      }

      // on_delegation：父侧观察子代理完成，把有价值的结果交给记忆 provider 沉淀。
      // 非阻塞、失败静默；provider 内部有长度门槛，一句话回执不会写进记忆。
      if (result && result.output.trim().length > 0) {
        const extract: ExtractFn = (conversation) =>
          Effect.gen(function* () {
            const cfg = (yield* config.get()).memory?.extraction
            if (cfg?.enabled === false) return 0
            const existing = yield* Effect.promise(() => readMemories())
            const added = yield* runExtraction({
              extractor: ({ conversation: conv, existing: ex }) =>
                Effect.gen(function* () {
                  const mdl = cfg?.model
                    ? yield* getModel(...(cfg.model.split("/") as [ProviderV2.ID, ModelV2.ID]), sessionID, false)
                    : ((yield* provider.getSmallModel(lastUser.model.providerID)) ??
                      (yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID, false)))
                  const ag = yield* agents.get("summary")
                  if (!ag) return [] as string[]
                  const text = yield* llm
                    .stream({
                      agent: ag,
                      user: lastUser,
                      system: [],
                      small: true,
                      tools: {},
                      model: mdl,
                      sessionID,
                      retries: 2,
                      messages: [{ role: "user", content: formatExtractionPrompt(conv, ex) }],
                    })
                    .pipe(
                      Stream.filter(LLMEvent.is.textDelta),
                      Stream.map((e) => e.text),
                Stream.mkString,
                Effect.catchCause(() => Effect.succeed("")),
              )
              return parseExtractionResult(text)
                }),
              sink: memorySink,
              existing,
              conversation,
              config: { minTurns: 1, model: cfg?.model ?? "", maxMemories: cfg?.max_memories ?? 3 },
            })
            yield* Effect.promise(() => syncMemories()).pipe(Effect.catchCause(() => Effect.void))
            return added.length
          })
        yield* getMemoryProvider()
          .onDelegation({ task: task.prompt, result: result.output, extract })
          .pipe(Effect.catchCause(() => Effect.void), Effect.forkIn(scope))
      }

      if (!result) {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            error: error ? `Tool execution failed: ${error.message}` : "Tool execution failed",
            time: {
              start: part.state.status === "running" ? part.state.time.start : Date.now(),
              end: Date.now(),
            },
            metadata: part.state.status === "pending" ? undefined : part.state.metadata,
            input: part.state.input,
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!task.command) return

      const summaryUserMsg: SessionV1.User = {
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: lastUser.agent,
        model: lastUser.model,
      }
      yield* sessions.updateMessage(summaryUserMsg)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summaryUserMsg.id,
        sessionID,
        type: "text",
        text: "Summarize the task tool output above and continue with your task.",
        synthetic: true,
      } satisfies SessionV1.TextPart)
    })

    const shellImpl = Effect.fn("SessionPrompt.shellImpl")(function* (input: ShellInput, ready?: Latch.Latch) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const markReady = ready ? ready.open.pipe(Effect.asVoid) : Effect.void
          const { msg, part, cwd } = yield* Effect.gen(function* () {
            const ctx = yield* InstanceState.context
            const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
            if (session.revert) {
              yield* revert.cleanup(session)
            }
            const agent = yield* agents.get(input.agent)
            if (!agent) {
              const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
              const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
              const error = new NamedError.Unknown({ message: `Agent not found: "${input.agent}".${hint}` })
              yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
              throw error
            }
            const model = input.model ?? agent.model ?? (yield* currentModel(input.sessionID))
            const userMsg: SessionV1.User = {
              id: input.messageID ?? MessageID.ascending(),
              sessionID: input.sessionID,
              time: { created: Date.now() },
              role: "user",
              agent: input.agent,
              model: { providerID: model.providerID, modelID: model.modelID },
            }
            yield* sessions.updateMessage(userMsg)
            const userPart: SessionV1.Part = {
              type: "text",
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: input.sessionID,
              text: "The following tool was executed by the user",
              synthetic: true,
            }
            yield* sessions.updatePart(userPart)

            const msg: SessionV1.Assistant = {
              id: MessageID.ascending(),
              sessionID: input.sessionID,
              parentID: userMsg.id,
              mode: input.agent,
              agent: input.agent,
              cost: 0,
              path: { cwd: ctx.directory, root: ctx.worktree },
              time: { created: Date.now() },
              role: "assistant",
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.modelID,
              providerID: model.providerID,
            }
            yield* sessions.updateMessage(msg)
            const started = Date.now()
            const part: SessionV1.ToolPart = {
              type: "tool",
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: input.sessionID,
              tool: ShellID.ToolID,
              callID: ulid(),
              state: {
                status: "running",
                time: { start: started },
                input: { command: input.command },
              },
            }
            yield* sessions.updatePart(part)
            return { msg, part, cwd: ctx.directory }
          }).pipe(Effect.ensuring(markReady))

          const cfg = yield* config.get()
          // Shell.preferred 可能返回 undefined（无可用 shell）：沿用仓库既有约定补空串
          // （tool/shell.ts 亦为 Shell.acceptable(cfg.shell) ?? ""），非新增行为。
          const sh = Shell.preferred(cfg.shell) ?? ""
          const args = Shell.args(sh, input.command, cwd)
          let output = ""
          let aborted = false

          const finish = Effect.uninterruptible(
            Effect.gen(function* () {
              if (aborted) {
                output += "\n\n" + ["<metadata>", "User aborted the command", "</metadata>"].join("\n")
              }
              const completed = Date.now()
              if (!msg.time.completed) {
                msg.time.completed = completed
                yield* sessions.updateMessage(msg)
              }
              if (part.state.status === "running") {
                part.state = {
                  status: "completed",
                  time: { ...part.state.time, end: completed },
                  input: part.state.input,
                  title: "",
                  metadata: { output },
                  output,
                }
                yield* sessions.updatePart(part)
              }
            }),
          )

          const exit = yield* restore(
            Effect.gen(function* () {
              const shellEnv = yield* plugin.trigger(
                "shell.env",
                { cwd, sessionID: input.sessionID, callID: part.callID },
                { env: {} },
              )
              const cmd = ChildProcess.make(sh, args, {
                cwd,
                extendEnv: true,
                env: { ...shellEnv.env, TERM: "dumb" },
                stdin: "ignore",
                forceKillAfter: "3 seconds",
              })
              const handle = yield* spawner.spawn(cmd)
              yield* Stream.runForEach(decodeSubprocessStream(handle.all), (chunk) =>
                Effect.gen(function* () {
                  output += chunk
                  if (part.state.status === "running") {
                    part.state.metadata = { output }
                    yield* sessions.updatePart(part)
                  }
                }),
              )
              yield* handle.exitCode
            }).pipe(Effect.scoped, Effect.orDie),
          ).pipe(Effect.exit)

          if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) {
            aborted = true
          }
          yield* finish

          if (Exit.isFailure(exit) && !aborted && !Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.failCause(exit.cause)
          }

          return { info: msg, parts: [part] }
        }),
      )
    })

    const getModel = Effect.fn("SessionPrompt.getModel")(function* (
      providerID: ProviderV2.ID,
      modelID: ModelV2.ID,
      sessionID: SessionID,
      /**
       * 是否在模型不存在时向界面发布错误事件。
       * 兜底链路（会话模型下线 → 退化到默认模型）必须传 false：兜底成功时
       * 用户不该看到红色报错，否则「发送提示词失败」的观感依旧存在。
       */
      notify = true,
    ) {
      const exit = yield* provider.getModel(providerID, modelID).pipe(Effect.exit)
      if (Exit.isSuccess(exit)) return exit.value
      const err = Cause.squash(exit.cause)
      if (notify && Provider.ModelNotFoundError.isInstance(err)) {
        const hint = err.suggestions?.length ? ` Did you mean: ${err.suggestions.join(", ")}?` : ""
        yield* events.publish(Session.Event.Error, {
          sessionID,
          error: new NamedError.Unknown({
            message: `Model not found: ${err.providerID}/${err.modelID}.${hint}`,
          }).toObject(),
        })
      }
      return yield* Effect.die(err)
    })

    const currentModel = Effect.fnUntraced(function* (sessionID: SessionID) {
      const repository = makeSessionRepository(db)
      const current = yield* repository.getSessionModel(sessionID)
      if (current) {
        return {
          providerID: ProviderV2.ID.make(current.providerID),
          modelID: ModelV2.ID.make(current.id),
          ...(current.variant && current.variant !== "default" ? { variant: current.variant } : {}),
        }
      }
      const match = yield* sessions
        .findMessage(sessionID, (m) => m.info.role === "user" && !!m.info.model)
        .pipe(Effect.orDie)
      if (Option.isSome(match) && match.value.info.role === "user") return match.value.info.model
      return yield* provider.defaultModel().pipe(Effect.orDie)
    })

    const createUserMessage = Effect.fn("SessionPrompt.createUserMessage")(function* (input: PromptInput) {
      const agentName = input.agent
      const ag = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!ag) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const model = input.model ?? ag.model ?? (yield* currentModel(input.sessionID))
      const same = ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID

      // Thinking-keyword detection first (cheap string scan) so we know whether a
      // model lookup is warranted even when the agent declares no variant.
      const userText = input.parts
        .filter((p) => p.type === "text")
        .map((p) => (p as { text: string }).text)
        .join(" ")
      const thinkingTarget = thinkingKeywordTarget(userText)

      // Resolve the model's declared variants lazily: only when no explicit variant
      // was given AND (the agent declares a variant OR the user text requests deeper
      // thinking). This lets the thinking-keyword upgrade work for any model that
      // declares reasoning variants, not only agent-configured ones.
      const full =
        !input.variant && (ag.variant || thinkingTarget)
          ? yield* provider
              .getModel(model.providerID, model.modelID)
              .pipe(Effect.catchIf(Provider.ModelNotFoundError.isInstance, () => Effect.succeed(undefined)))
          : undefined

      // Agent-configured variant applies only when we're actually on the agent's model.
      const variant = input.variant ?? (ag.variant && same && full?.variants?.[ag.variant] ? ag.variant : undefined)

      // Thinking-keyword upgrade (mirrors reference agent hasUltrathinkKeyword): if the
      // user explicitly asks for deeper reasoning in their text parts, upgrade the
      // reasoning-effort variant to the strongest available tier. Only applies when
      // no explicit variant was requested and the model declares reasoning variants.
      const thinkingVariant =
        !input.variant && full?.variants ? resolveThinkingVariant(thinkingTarget, full.variants) : undefined
      const resolvedVariant = thinkingVariant ?? variant

      const info: SessionV1.User = {
        id: input.messageID ?? MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        tools: input.tools,
        agent: ag.name,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
          variant: resolvedVariant,
        },
        system: input.system,
        format: input.format,
      }

      const current = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      if (
        current.agent !== info.agent ||
        current.model?.providerID !== info.model.providerID ||
        current.model?.id !== info.model.modelID ||
        (current.model?.variant === "default" ? undefined : current.model?.variant) !== info.model.variant
      ) {
        yield* sessions.setAgentModel({
          sessionID: input.sessionID,
          agent: info.agent,
          model: {
            id: info.model.modelID,
            providerID: info.model.providerID,
            variant: info.model.variant ?? "default",
          },
          time: info.time.created,
        })
      }

      yield* Effect.addFinalizer(() => instruction.clear(info.id))

      type Draft<T> = T extends SessionV1.Part ? Omit<T, "id"> & { id?: string } : never
      const assign = (part: Draft<SessionV1.Part>): SessionV1.Part => ({
        ...part,
        id: part.id ? PartID.make(part.id) : PartID.ascending(),
      })

      const resolvePart: (part: PromptInput["parts"][number]) => Effect.Effect<Draft<SessionV1.Part>[]> = Effect.fn(
        "SessionPrompt.resolveUserPart",
      )(function* (part) {
        if (part.type === "file") {
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            yield* Effect.logDebug("mcp resource", { clientName, uri, mime: part.mime })
            const pieces: Draft<SessionV1.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]
            const exit = yield* mcp.readResource(clientName, uri).pipe(Effect.exit)
            if (Exit.isSuccess(exit)) {
              const content = exit.value
              if (!content) throw new Error(`Resource not found: ${clientName}/${uri}`)
              const items = Array.isArray(content.contents) ? content.contents : [content.contents]
              for (const c of items) {
                if (!c || typeof c !== "object") continue
                if ("text" in c && typeof c.text === "string" && c.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: c.text,
                  })
                } else if ("blob" in c && typeof c.blob === "string" && c.blob) {
                  const mime = "mimeType" in c && typeof c.mimeType === "string" ? c.mimeType : part.mime
                  const filename = "uri" in c && typeof c.uri === "string" ? c.uri : part.filename
                  const size = mcpResourceBase64Size(c.blob)
                  if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) is not a supported attachment type]`,
                    })
                    continue
                  }
                  if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) exceeds ${formatMcpResourceBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
                    })
                    continue
                  }
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary MCP resource attached: ${filename ?? uri} (${mime})]`,
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "file",
                    mime,
                    filename,
                    url: `data:${mime};base64,${c.blob}`,
                  })
                }
              }
            } else {
              const error = Cause.squash(exit.cause)
              yield* Effect.logError("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }
            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: decodeDataUrl(part.url),
                  },
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
              }
              break
            case "file:": {
              yield* Effect.logDebug("file", { mime: part.mime })
              const filepath = fileURLToPath(part.url)
              const mime = (yield* fsys.isDir(filepath)) ? "application/x-directory" : part.mime

              const { read } = yield* registry.named()
              const execRead = (args: Parameters<typeof read.execute>[0], extra?: Tool.Context["extra"]) => {
                const controller = new AbortController()
                return read
                  .execute(args, {
                    sessionID: input.sessionID,
                    abort: controller.signal,
                    agent: input.agent!,
                    messageID: info.id,
                    extra: { bypassCwdCheck: true, ...extra },
                    messages: [],
                    metadata: () => Effect.void,
                    ask: () => Effect.void,
                  })
                  .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
              }

              if (mime === "text/plain") {
                let offset: number | undefined
                let limit: number | undefined
                const range = { start: url.searchParams.get("start"), end: url.searchParams.get("end") }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0] ?? part.url
                  // 一律按十进制解析：parseInt 无 radix 时 "0x1f" 会被当成十六进制。
                  const rawStart = Number.parseInt(range.start, 10)
                  const rawEnd = range.end ? Number.parseInt(range.end, 10) : undefined
                  // NaN 不能流进 read 工具的 offset —— read 不会因此报错，只会读到错误位置。
                  let start = Number.isNaN(rawStart) ? 1 : rawStart
                  let end = rawEnd !== undefined && !Number.isNaN(rawEnd) ? rawEnd : undefined
                  if (start === end) {
                    const symbols = yield* lsp.documentSymbol(filePathURI).pipe(Effect.catch(() => Effect.succeed([])))
                    for (const symbol of symbols) {
                      let r: LSP.Range | undefined
                      if ("range" in symbol) r = symbol.range
                      else if ("location" in symbol) r = symbol.location.range
                      // URL 里的 start 是 read 工具的 1 基行号，LSP 的 line 是 0 基：
                      // 比较与回写都必须换算，否则「跳到符号」永远差一行。
                      if (r?.start?.line !== undefined && r.start.line === start - 1) {
                        start = r.start.line + 1
                        end = (r.end?.line ?? r.start.line) + 1
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  // end < offset 时不能向 read 工具传负数 limit。
                  if (end) limit = Math.max(1, end - (offset - 1))
                }
                const args = { filePath: filepath, offset, limit }
                const pieces: Draft<SessionV1.Part>[] = [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]
                const exit = yield* provider.getModel(info.model.providerID, info.model.modelID).pipe(
                  Effect.flatMap((mdl) => execRead(args, { model: mdl })),
                  Effect.exit,
                )
                if (Exit.isSuccess(exit)) {
                  const result = exit.value
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  })
                  if (result.attachments?.length) {
                    pieces.push(
                      ...result.attachments.map((a) => ({
                        ...a,
                        synthetic: true,
                        filename: a.filename ?? part.filename,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })),
                    )
                  } else {
                    pieces.push({ ...part, mime, messageID: info.id, sessionID: input.sessionID })
                  }
                } else {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read file", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                  })
                }
                return pieces
              }

              if (mime === "application/x-directory") {
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read directory", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  return [
                    {
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    },
                  ]
                }
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: exit.value.output,
                  },
                  { ...part, mime, messageID: info.id, sessionID: input.sessionID },
                ]
              }

              return [
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  synthetic: true,
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url:
                    `data:${mime};base64,` +
                    Buffer.from(yield* fsys.readFile(filepath).pipe(Effect.catch(Effect.die))).toString("base64"),
                  mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
            }
          }
        }

        if (part.type === "agent") {
          const perm = Permission.evaluate("task", part.name, ag.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            { ...part, messageID: info.id, sessionID: input.sessionID },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text:
                " Use the above message and context to generate a prompt and call the task tool with subagent: " +
                part.name +
                hint,
            },
          ]
        }

        return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
      })

      const resolvedParts = yield* Effect.forEach(input.parts, resolvePart, { concurrency: "unbounded" }).pipe(
        Effect.map((x) => x.flat().map(assign)),
      )

      yield* plugin.trigger(
        "chat.message",
        {
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          messageID: input.messageID,
          variant: input.variant,
        },
        { message: info, parts: resolvedParts },
      )

      const parts = yield* Effect.forEach(resolvedParts, (part) =>
        part.type === "file" && part.mime.startsWith("image/")
          ? image.normalize(part).pipe(
              Effect.catchIf(
                (error) => error instanceof Image.ResizerUnavailableError,
                () => Effect.succeed(part),
              ),
            )
          : Effect.succeed(part),
      )

      const parsed = decodeMessageInfo(info, { errors: "all", propertyOrder: "original" })
      if (Exit.isFailure(parsed)) {
        yield* Effect.logError("invalid user message before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          agent: info.agent,
          model: info.model,
          cause: Cause.pretty(parsed.cause),
        })
      }
      for (const [index, part] of parts.entries()) {
        const p = decodeMessagePart(part, { errors: "all", propertyOrder: "original" })
        if (Exit.isSuccess(p)) continue
        yield* Effect.logError("invalid user part before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: part.id,
          partType: part.type,
          index,
          cause: Cause.pretty(p.cause),
          part,
        })
      }

      yield* sessions.updateMessage(info)
      for (const part of parts) yield* sessions.updatePart(part)

      return { info, parts }
    }, Effect.scoped)

    const prompt: (input: PromptInput) => Effect.Effect<SessionV1.WithParts, Image.Error> = Effect.fn(
      "SessionPrompt.prompt",
    )(function* (input: PromptInput) {
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      yield* revert.cleanup(session)
      const message = yield* createUserMessage(input)
      yield* sessions.touch(input.sessionID)

      const permissions: PermissionV1.Rule[] = []
      for (const [t, enabled] of Object.entries(input.tools ?? {})) {
        permissions.push({ permission: t, action: enabled ? "allow" : "deny", pattern: "*" })
      }
      if (permissions.length > 0) {
        session.permission = permissions
        yield* sessions.setPermission({ sessionID: session.id, permission: permissions })
      }

      if (input.noReply === true) return message
      return yield* loop({ sessionID: input.sessionID })
    })

    const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role !== "user").pipe(Effect.orDie)
      if (Option.isSome(match)) return match.value
      const msgs = yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orDie)
      // 索引取值可能为 undefined：取不到消息就是原来的"不可能"分支，保持抛出语义。
      const first = msgs[0]
      if (first !== undefined) return first
      throw new Error("Impossible")
    })

    const runLoop: (sessionID: SessionID) => Effect.Effect<SessionV1.WithParts> = Effect.fn("SessionPrompt.run")(
      function* (sessionID: SessionID) {
        const ctx = yield* InstanceState.context
        let structured: unknown
        let step = 0
        let resumes = 0
        // Token budget continuation state (from "+500k" / "use 2M tokens" user
        // instructions). Parsed once from the first real user message; keeps the
        // loop running until the budget is consumed or progress diminishes.
        let budget: BudgetState | undefined
        let budgetParsed = false
        // Output-length escalation: on the first finish="length" turn, retry the
        // request with the configurable escalate cap (default 64k) before falling
        // back to resume messages.
        let escalatedOutputMax: number | undefined
        let consecutiveToolOnlySteps = 0
        let recentToolRounds: string[][] = []
        // 技能沉淀闭环的触发计数：累计工具迭代数达阈值后，在会话退出时 fork 一次沉淀。
        const learningTrigger = createTrigger()
        // 只对每个 assistant 消息计一次数：下面的 continue 分支（截断重试、溢出压缩、
        // token 预算续跑）会在同一条 assistant 消息上反复回到循环顶部，不去重会把
        // 同一批工具反复累加、让阈值提前达成。
        let countedAssistantID: string | undefined
        // 收尾守卫：同一轮最多追问一次，避免死循环
        let verifyNudged = false
        // P0-2 goal 闭环：记录上一次已回灌的判官 fail 理由，按 reason 去重。
        let injectedGoalFeedback: string | undefined
        const session = yield* sessions.get(sessionID).pipe(Effect.orDie)

        // 记忆抽取器的唯一工厂：周期抽取 / 压缩前抽取 / 子代理委派共用同一条 LLM 路径，
        // 避免三处各写一遍 provider/agents/llm 接线后漂移。
        const makeMemoryExtractor =
          (model: string | undefined, lastUser: SessionV1.User): Extractor =>
          ({ conversation, existing: ex }) =>
            Effect.gen(function* () {
              const mdl = model
                ? yield* getModel(...(model.split("/") as [ProviderV2.ID, ModelV2.ID]), sessionID, false)
                : ((yield* provider.getSmallModel(lastUser.model.providerID)) ??
                  (yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID, false)))
              const ag = yield* agents.get("summary")
              if (!ag) return [] as string[]
              const text = yield* llm
                .stream({
                  agent: ag,
                  user: lastUser,
                  system: [],
                  small: true,
                  tools: {},
                  model: mdl,
                  sessionID,
                  retries: 2,
                  messages: [{ role: "user", content: formatExtractionPrompt(conversation, ex) }],
                })
                .pipe(
                  Stream.filter(LLMEvent.is.textDelta),
                  Stream.map((e) => e.text),
                  Stream.mkString,
                  Effect.orDie,
                )
              return parseExtractionResult(text)
            })

        // on_pre_compress：压缩会丢弃旧消息，丢弃前先把其中事实抽进记忆，避免永久丢失。
        // 非阻塞、失败静默；冷却期内跳过，避免压缩频繁时反复打 LLM。
        const captureBeforeCompress = (msgs: SessionV1.WithParts[], lastUser: SessionV1.User) =>
          Effect.gen(function* () {
            const cfg = (yield* config.get()).memory?.extraction
            if (cfg?.enabled === false) return
            cleanupExpiredCooldowns()
            if (Date.now() < (extractionCooldowns.get(sessionID) ?? 0)) return
            const extract: ExtractFn = (conversation) =>
              Effect.gen(function* () {
                const existing = yield* Effect.promise(() => readMemories())
                const added = yield* runExtraction({
                  extractor: makeMemoryExtractor(cfg?.model, lastUser),
                  sink: memorySink,
                  existing,
                  conversation,
                  config: { minTurns: 1, model: cfg?.model ?? "", maxMemories: cfg?.max_memories ?? 5 },
                })
                yield* Effect.promise(() => syncMemories()).pipe(Effect.catchCause(() => Effect.void))
                return added.length
              })
            yield* getMemoryProvider().onPreCompress({ messages: msgs, extract })
          }).pipe(
            Effect.catchCause(() =>
              Effect.sync(() => recordExtractionFailure(sessionID)).pipe(
                Effect.andThen(
                  Effect.logInfo("pre-compress memory extraction failed; backing off", { "session.id": sessionID }),
                ),
              ),
            ),
            Effect.forkIn(scope),
          )

        // 技能沉淀复盘（双触发共用）：阈值中途触发一次 + 会话退出兜底。
        // 非阻塞 fork；失败只告警，绝不影响主循环。
        const forkLearningReview = (
          msgs: SessionV1.WithParts[],
          lastUser: SessionV1.User,
          learningCfg: { model?: string; max_actions?: number } | undefined,
        ) =>
          Effect.gen(function* () {
            const transcript = msgs
              .flatMap((msg) => msg.parts)
              .filter((part): part is SessionV1.TextPart => part.type === "text" && !part.synthetic)
              .map((part) => part.text)
              .join("\n")
              .slice(-12_000)
            const loadedSkills = msgs
              .flatMap((msg) => msg.parts)
              .flatMap((part) => {
                if (part.type !== "tool" || part.tool !== "skill") return []
                const name = part.state.input.name
                return typeof name === "string" ? [name] : []
              })
            const store = makeSkillStore(gycSkillsHome())
            // store.list() 失败不应让整次沉淀 fiber 直接终止（原先在 catchCause 之外，
            // 一旦技能目录读取异常，本次沉淀会静默丢失）。降级为空列表继续。
            const existing = yield* Effect.promise(() => store.list().catch(() => []))
            yield* runReview({
              root: gycSkillsHome(),
              sessionId: sessionID,
              transcript,
              loadedSkills,
              skills: existing,
              store,
              reviewer: ({ prompt }) =>
                Effect.gen(function* () {
                  const mdl = learningCfg?.model
                    ? yield* getModel(...(learningCfg.model.split("/") as [ProviderV2.ID, ModelV2.ID]), sessionID, false)
                    : ((yield* provider.getSmallModel(lastUser.model.providerID)) ??
                      (yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID, false)))
                  const ag = yield* agents.get("summary")
                  if (!ag) return ""
                  return yield* llm
                    .stream({
                      agent: ag,
                      user: lastUser,
                      system: [],
                      small: true,
                      tools: {},
                      model: mdl,
                      sessionID,
                      retries: 2,
                      messages: [{ role: "user", content: prompt }],
                    })
                    .pipe(
                      Stream.filter(LLMEvent.is.textDelta),
                      Stream.map((e) => e.text),
                      Stream.mkString,
                      Effect.orDie,
                    )
                }),
              maxActions: learningCfg?.max_actions ?? 5,
            }).pipe(Effect.catchCause(() => Effect.logWarning("技能沉淀失败；已跳过", { "session.id": sessionID })))
          }).pipe(Effect.forkIn(scope))

        while (true) {
          yield* status.set(sessionID, { type: "busy" })
          yield* Effect.logDebug("loop", { "session.id": sessionID, step })

          let msgs = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
            Effect.provideService(Database.Service, database),
          )

          const { user: lastUser, assistant: lastAssistant, finished: lastFinished, tasks } = MessageV2.latest(msgs)

          if (!lastUser) {
            // 不可恢复的前提违反：runLoop 的返回类型要求返回一条消息，
            // 而没有任何 user 消息时无法构造请求。这里显式 die（而非裸 throw），
            // 让 defect 语义清晰，并由外层崩溃分级统一记录。
            yield* Effect.logError("no user message found in stream; corrupted session state", {
              "session.id": sessionID,
            })
            return yield* Effect.die(new Error("No user message found in stream. This should never happen."))
          }

          const lastAssistantMsg = msgs.findLast(
            (msg) => msg.info.role === "assistant" && msg.info.id === lastAssistant?.id,
          )
          // Some providers return "stop" even when the assistant message contains
          // tool calls. Keep the loop running so tool results can be sent back to
          // the model, but ignore cleanup-marked interrupted orphans.
          const hasToolCalls =
            lastAssistantMsg?.parts.some(
              (part) => part.type === "tool" && !part.metadata?.providerExecuted && !isOrphanedInterruptedTool(part),
            ) ?? false

          // 累计本轮的工具迭代数，供沉淀触发判定使用（同一 assistant 消息只计一次）。
          if (lastAssistant !== undefined && lastAssistant.id !== countedAssistantID) {
            countedAssistantID = lastAssistant.id
            learningTrigger.addToolIterations(toolSignatures(lastAssistantMsg?.parts ?? []).length)
          }

          // 双触发之一：阈值在会话中途达成时立刻沉淀，不必等会话结束
          // （长任务 / 中途崩溃场景不丢经验）。markReviewed 保证同一会话只沉淀一次。
          {
            const learningCfg = (yield* config.get()).learning
            if (learningCfg?.enabled !== false && learningTrigger.shouldReview()) {
              learningTrigger.markReviewed()
              yield* forkLearningReview(msgs, lastUser, learningCfg)
            }
          }

          // 输出 token 上限命中：注入精炼接续指令，让模型不道歉不复述地继续写
          if (lastAssistant?.finish === "length" && !hasToolCalls && lastUser.id < lastAssistant.id && resumes < 8) {
            // First truncation: escalate the output cap (bounded by the model's
            // output limit and the configurable escalate ceiling, default 64k)
            // and retry once (aligned with reference agent max_output_tokens
            // escalate) before falling back to resume-message continuation.
            if (escalatedOutputMax === undefined) {
              const cfgInfo = yield* config.get()
              // Resolve the model for its output limit, but degrade to the
              // escalate cap (default 64k) instead of aborting the recovery
              // path if resolution fails.
              const escalateModel = yield* getModel(
                lastUser.model.providerID,
                lastUser.model.modelID,
                sessionID,
              ).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
              escalatedOutputMax = escalateOutputMax(
                escalateModel ?? { limit: { output: Number.POSITIVE_INFINITY } },
                cfgInfo.llm?.escalate_output_token_max,
              )
              yield* Effect.logWarning("output token limit hit, escalating output cap", {
                "session.id": sessionID,
                messageID: lastAssistant.id,
                cap: escalatedOutputMax,
              })
              continue
            }
            resumes += 1
            yield* Effect.logWarning("output token limit hit, resuming", {
              "session.id": sessionID,
              messageID: lastAssistant.id,
              resume: resumes,
            })
            const continueUserMsg: SessionV1.User = {
              id: MessageID.ascending(),
              sessionID,
              time: { created: Date.now() },
              role: "user",
              agent: lastUser.agent,
              model: { providerID: lastUser.model.providerID, modelID: lastUser.model.modelID },
            }
            yield* sessions.updateMessage(continueUserMsg)
            yield* sessions.updatePart({
              type: "text",
              id: PartID.ascending(),
              messageID: continueUserMsg.id,
              sessionID,
              text: "Output token limit hit. Resume directly from where you left off — no apology, no repetition.",
              synthetic: true,
            } satisfies SessionV1.Part)
            continue
          }

          // Token budget continuation: keep the loop running toward a user-set
          // token budget (e.g. "+500k" / "use 2M tokens") even after the model
          // would normally stop. Parse once, then continue until budget consumed
          // or continuation turns show diminishing returns.
          if (!budgetParsed) {
            budgetParsed = true
            const budgetText = msgs
              .filter((m) => m.info.role === "user")
              .flatMap((m) => m.parts)
              .filter((p): p is SessionV1.TextPart => p.type === "text" && !("synthetic" in p && p.synthetic))
              .map((p) => (p as { text: string }).text)
              .join(" ")
            const target = parseTokenBudgetNL(budgetText)
            if (target) budget = { budget: target, used: 0, continuations: 0, lastIncrement: 0 }
          }

          if (
            budget &&
            lastAssistant?.finish &&
            lastAssistant.finish !== "length" &&
            !hasToolCalls &&
            lastUser.id < lastAssistant.id
          ) {
            // 去重：continue 回到循环顶部时 lastFinished 仍是同一条 assistant 消息，
            // 不去重会把同一份 usage 反复累加进 budget.used（记账偏大、提前停止续跑）。
            if (budget.countedMessageID !== lastFinished?.id) {
              const increment = lastFinished?.tokens?.total ?? lastFinished?.tokens?.output ?? 0
              budget.used += increment
              budget.lastIncrement = increment
              budget.countedMessageID = lastFinished?.id
            }
            const { action } = checkTokenBudget(budget)
            if (action === "continue") {
              budget.continuations += 1
              yield* Effect.logInfo("token budget continuation", {
                "session.id": sessionID,
                budget: budget.budget,
                used: budget.used,
                continuation: budget.continuations,
              })
              const continueUserMsg: SessionV1.User = {
                id: MessageID.ascending(),
                sessionID,
                time: { created: Date.now() },
                role: "user",
                agent: lastUser.agent,
                model: { providerID: lastUser.model.providerID, modelID: lastUser.model.modelID },
              }
              yield* sessions.updateMessage(continueUserMsg)
              yield* sessions.updatePart({
                type: "text",
                id: PartID.ascending(),
                messageID: continueUserMsg.id,
                sessionID,
                text: budgetContinuationMessage(budget.used / budget.budget),
                synthetic: true,
              } satisfies SessionV1.Part)
              continue
            }
          }

          if (
            lastAssistant?.finish &&
            // unknown 对齐上游 opencode v1.18.21：provider 返回未识别 finish
            // reason 时继续响应而非提前停止（OpenAI Responses 协议缺 reason 时
            // 即产出 unknown）；与下方 finished 判定及 TUI 前端的豁免保持一致。
            !["tool-calls", "unknown"].includes(lastAssistant.finish) &&
            !hasToolCalls &&
            lastUser.id < lastAssistant.id
          ) {
            const orphan = lastAssistantMsg?.parts.find(
              (part): part is SessionV1.ToolPart => part.type === "tool" && isOrphanedInterruptedTool(part),
            )
            if (orphan) {
              yield* Effect.logWarning("loop exit with orphaned interrupted tool", {
                "session.id": sessionID,
                messageID: lastAssistant.id,
                tool: orphan.tool,
                callID: orphan.callID,
              })
            }
            // 技能沉淀闭环（双触发之二）：会话退出时兜底沉淀。
            // 若中途已达阈值则此处 shouldReview() 已为假，不会重复触发。
            {
              const learningCfg = (yield* config.get()).learning
              if (learningCfg?.enabled !== false && learningTrigger.shouldReview()) {
                learningTrigger.markReviewed()
                yield* forkLearningReview(msgs, lastUser, learningCfg)
              }
            }
            // 收尾守卫：改完代码但本轮无新鲜验证证据 → 注入一次有界追问后继续。
            // 与 hermes verification_stop 对齐；纯文档改动在 shouldNudgeVerification 内自动豁免。
            if (!verifyNudged) {
              const verifyMode = (yield* config.get()).verify?.on_stop
              if (verifyOnStopEnabled(verifyMode, !session.parentID)) {
                const changed = extractChangedPaths(lastAssistantMsg?.parts ?? [])
                if (changed.length > 0) {
                  const evidence = yield* Effect.promise(() => readVerificationEvidence())
                  const decision = shouldNudgeVerification({ changedPaths: changed, evidence })
                  if (decision.nudge) {
                    verifyNudged = true
                    yield* Effect.logInfo("verify-on-stop nudge", {
                      "session.id": sessionID,
                      files: decision.files?.length ?? 0,
                    })
                    const continueUserMsg: SessionV1.User = {
                      id: MessageID.ascending(),
                      sessionID,
                      time: { created: Date.now() },
                      role: "user",
                      agent: lastUser.agent,
                      model: { providerID: lastUser.model.providerID, modelID: lastUser.model.modelID },
                    }
                    yield* sessions.updateMessage(continueUserMsg)
                    yield* sessions.updatePart({
                      type: "text",
                      id: PartID.ascending(),
                      messageID: continueUserMsg.id,
                      sessionID,
                      text: buildVerificationNudge(decision.files ?? []),
                      synthetic: true,
                    } satisfies SessionV1.Part)
                    continue
                  }
                }
              }
            }
            yield* Effect.logDebug("exiting loop", { "session.id": sessionID })
            break
          }

          step++
          if (step === 1)
            yield* title({
              session,
              modelID: lastUser.model.modelID,
              providerID: lastUser.model.providerID,
              history: msgs,
            }).pipe(Effect.ignore, Effect.forkIn(scope))

          // Cross-session memory extraction: every N turns, asynchronously ask a
          // cheap model to distill durable facts/decisions/learnings from the
          // recent conversation and persist them to the memory file.
          // Non-blocking: failures never interrupt the main loop.
          const memoryCfg = (yield* config.get()).memory?.extraction
          // min_turns 允许配 0（Schema.optional(NonNegativeInt)），但 0 会让 step % 0 = NaN、
          // 条件恒 false，记忆抽取永久失效；0 的语义是"每轮都抽"，故周期下限取 1。
          // 默认 8（原 3）：对齐最小 token 目标，抽取是每轮 fork 的后台 LLM 调用，
          // 拉长周期可减约 60% 抽取开销（10min 冷却仍然兜底）。
          const memoryMinTurns = memoryCfg?.min_turns ?? 8
          const memoryPeriod = memoryMinTurns > 0 ? memoryMinTurns : 1
          if (memoryCfg?.enabled !== false && step % memoryPeriod === 0) {
            // P1 修复：检查前先清理过期条目，避免过期条目占用 cap 空间
            cleanupExpiredCooldowns()
            const coolingDown = Date.now() < (extractionCooldowns.get(sessionID) ?? 0)
            yield* Effect.gen(function* () {
              if (coolingDown) {
                yield* Effect.logInfo("memory extraction skipped (cooldown)", { "session.id": sessionID })
                return
              }
              const recent = msgs
                .filter((m) => m.info.role === "user")
                .flatMap((m) => m.parts)
                .filter((p): p is SessionV1.TextPart => p.type === "text" && !("synthetic" in p && p.synthetic))
                .map((p) => (p as { text: string }).text)
                .join(" ")
                .slice(-2000)
              if (!recent.trim()) return
              const existing = yield* Effect.promise(() => readMemories())
              const cfg = memoryCfg
              const extractor = makeMemoryExtractor(cfg?.model, lastUser)
              const result = yield* runExtraction({
                extractor,
                sink: memorySink,
                existing,
                conversation: recent,
                config: {
                  minTurns: memoryPeriod,
                  model: cfg?.model ?? "",
                  maxMemories: cfg?.max_memories ?? 5,
                },
              }).pipe(
                // 抽取是后台非阻塞任务，任何缺陷（模型下线/网络抖动/目录变更）
                // 必须被吞掉，绝不能冒泡到 runLoop 导致整轮 prompt 500、TUI 弹
                // 「发送提示词失败」。失败时 result 为 []，主流程不受任何影响。
                Effect.catch(() => Effect.succeed([] as string[])),
              )
              yield* Effect.logInfo("memory extraction complete", { "session.id": sessionID, count: result.length })
              // Compact the memory file after extraction: dedup normalized
              // content and enforce the entry cap so the file does not grow
              // unboundedly. Failures are swallowed (best-effort maintenance).
              yield* Effect.promise(() => syncMemories()).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("memory sync failed; skipping compaction", { cause: String(cause) }),
                ),
              )
              // Dream synthesis: when the accumulated memory volume crosses the
              // threshold, ask the cheap model to synthesize a structured
              // summary and persist it back to the memory file. Same LLM path as
              // extraction; failures are swallowed so the main loop is untouched.
              const dreamEntries = yield* Effect.promise(() => readMemories())
              const dreamState = yield* Effect.promise(readDreamState)
              yield* maybeDream({
                state: dreamState,
                memoryCount: dreamEntries.length,
                memories: dreamEntries.map((e) => e.value).join("\n\n"),
                synthesizer: ({ prompt }) =>
                  Effect.gen(function* () {
                    const cfg = memoryCfg
                    const mdl = cfg?.model
                      ? yield* getModel(...(cfg.model.split("/") as [ProviderV2.ID, ModelV2.ID]), sessionID, false)
                      : ((yield* provider.getSmallModel(lastUser.model.providerID)) ??
                        (yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID, false)))
                    const ag = yield* agents.get("summary")
                    if (!ag) return ""
                    const text = yield* llm
                      .stream({
                        agent: ag,
                        user: lastUser,
                        system: [],
                        small: true,
                        tools: {},
                        model: mdl,
                        sessionID,
                        retries: 2,
                        messages: [{ role: "user", content: prompt }],
                      })
                      .pipe(
                        Stream.filter(LLMEvent.is.textDelta),
                        Stream.map((e) => e.text),
                        Stream.mkString,
                        Effect.orDie,
                      )
                    return text
                  }),
                writeMemory: (value) =>
                  Effect.promise(() => writeMemoryFile({ key: `dream_${Date.now()}`, value }, true)),
              })
                .pipe(
                  Effect.tap((next) => Effect.promise(() => writeDreamState(next))),
                  Effect.catch(() =>
                    Effect.logWarning("dream synthesis failed; skipped", { "session.id": sessionID }),
                  ),
                )
            }).pipe(
              Effect.catch(() =>
                Effect.sync(() => recordExtractionFailure(sessionID)).pipe(
                  Effect.andThen(Effect.logInfo("memory extraction failed; backing off", { "session.id": sessionID })),
                ),
              ),
              Effect.forkIn(scope),
            )
          }

          // 会话记录的模型可能已从服务商目录消失（改名/下线/切换 provider）。此时不直接崩，
          // 先退化到配置里的默认模型，仍拿不到才抛 defect——getModel 自身就是 die 语义，这里保持一致，
          // 避免把失败通道改成 E=unknown 污染 runLoop 的 Effect.Effect<WithParts> 签名。
          //
          // notify=false：兜底链路成功时不该向界面抛红色报错（否则用户看到「Model not found」
          // 仍会以为发送失败）。只有整条链路都拿不到模型时，才在最后统一发布错误事件。
          const staleModel = `${lastUser.model.providerID}/${lastUser.model.modelID}`
          const model = yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID, false).pipe(
            Effect.catchCause((cause) =>
              provider.defaultModel().pipe(
                Effect.flatMap((d) =>
                  getModel(d.providerID, d.modelID, sessionID, false).pipe(
                    Effect.tap(() =>
                      Effect.logWarning("session model missing; fell back to default model", {
                        "session.id": sessionID,
                        stale: staleModel,
                        fallback: `${d.providerID}/${d.modelID}`,
                      }),
                    ),
                    Effect.catchCause(() =>
                      Effect.gen(function* () {
                        const message = `无法解析模型 ${staleModel}，且默认模型 ${d.providerID}/${d.modelID} 也不可用`
                        yield* events.publish(Session.Event.Error, {
                          sessionID,
                          error: new NamedError.Unknown({
                            message: `${message}: ${Cause.squash(cause)}`,
                          }).toObject(),
                        })
                        return yield* Effect.die(new NamedError.Unknown({ message }))
                      }),
                    ),
                  ),
                ),
                Effect.orDie,
              ),
            ),
          )
          const task = tasks.pop()

          if (task?.type === "subtask") {
            yield* handleSubtask({ task, model, lastUser, sessionID, session, msgs })
            continue
          }

          if (task?.type === "compaction") {
            // 压缩会丢弃旧消息：丢弃前先把事实抽进记忆（非阻塞）。
            yield* captureBeforeCompress(msgs, lastUser)
            const result = yield* compaction.process({
              messages: msgs,
              parentID: lastUser.id,
              sessionID,
              auto: task.auto,
              overflow: task.overflow,
            })
            if (result === "stop") break
            // Compaction-boundary budget carryover (mirrors reference agent
            // finalContextTokensFromLastResponse): after a successful compaction
            // the context is fresh, so reset the diminishing-returns counters.
            // Otherwise a low increment from before compaction would prematurely
            // end the token-budget run on the new context.
            if (budget) {
              budget.continuations = 0
              budget.lastIncrement = 0
            }
            continue
          }

          // Micro-compaction first: time-based (a long idle gap expired the
          // prompt cache, so clear old tool results even when usage is below
          // the overflow threshold) or usage-based (context near the 85%
          // high-water mark). Returns true when it cleared tool outputs ->
          // rebuild the prompt (now smaller). Nothing cleared -> fall through
          // to the overflow check and full compaction.
          if (yield* compaction.microcompactIfNeeded({ sessionID, model })) continue

          if (
            lastFinished &&
            lastFinished.summary !== true &&
            (yield* compaction.isOverflow({ tokens: lastFinished.tokens, model }))
          ) {
            yield* captureBeforeCompress(msgs, lastUser)
            yield* compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true })
            continue
          }

          const agent = yield* agents.get(lastUser.agent)
          if (!agent) {
            const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
            const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
            const error = new NamedError.Unknown({ message: `Agent not found: "${lastUser.agent}".${hint}` })
            yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
            throw error
          }
          // 主 agent 此前默认 Infinity：漂移的循环既不会停，也无上限地烧 token。
          // 现给出有限默认值（MAX_STEPS，0 可显式恢复为不限制），子代理沿用更紧的 20 步。
          const configuredMaxSteps = (yield* config.get()).llm?.max_steps ?? MAX_STEPS
          const maxSteps =
            agent.steps ??
            (agent.mode === "subagent" ? SUBAGENT_MAX_STEPS : configuredMaxSteps === 0 ? Infinity : configuredMaxSteps)
          const isLastStep = step >= maxSteps
          msgs = yield* SessionReminders.apply({ messages: msgs, agent, session }).pipe(
            Effect.provideService(RuntimeFlags.Service, flags),
            Effect.provideService(FSUtil.Service, fsys),
            Effect.provideService(Session.Service, sessions),
          )

          const msg: SessionV1.Assistant = {
            id: MessageID.ascending(),
            parentID: lastUser.id,
            role: "assistant",
            mode: agent.name,
            agent: agent.name,
            variant: lastUser.model.variant,
            path: { cwd: ctx.directory, root: ctx.worktree },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: model.id,
            providerID: model.providerID,
            time: { created: Date.now() },
            sessionID,
          }
          yield* sessions.updateMessage(msg)

          const finalizeInterruptedAssistant = Effect.gen(function* () {
            if (msg.time.completed) return
            msg.error ??= MessageV2.fromError(new DOMException("Aborted", "AbortError"), {
              providerID: msg.providerID,
              aborted: true,
            })
            msg.time.completed = Date.now()
            yield* sessions.updateMessage(msg)
          })

          const handle = yield* processor
            .create({
              assistantMessage: msg,
              sessionID,
              model,
            })
            .pipe(Effect.onInterrupt(() => finalizeInterruptedAssistant))

          const outcome: "break" | "continue" = yield* Effect.gen(function* () {
            const lastUserMsg = msgs.findLast((m) => m.info.role === "user")
            const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false
            const promptOps = yield* ops()

            const tools = yield* SessionTools.resolve({
              agent,
              session,
              model,
              processor: handle,
              bypassAgentCheck,
              messages: msgs,
              promptOps,
            }).pipe(
              Effect.provideService(Plugin.Service, plugin),
              Effect.provideService(Permission.Service, permission),
              Effect.provideService(ToolRegistry.Service, registry),
              Effect.provideService(MCP.Service, mcp),
              Effect.provideService(Truncate.Service, truncate),
              Effect.provideService(RuntimeFlags.Service, flags),
              Effect.provideService(Hook.Service, hook),
            )

            if (lastUser.format?.type === "json_schema") {
              tools["StructuredOutput"] = createStructuredOutputTool({
                schema: lastUser.format.schema,
                onSuccess(output) {
                  structured = output
                },
              })
            }

            if (step === 1)
              yield* summary.summarize({ sessionID, messageID: lastUser.id }).pipe(Effect.ignore, Effect.forkIn(scope))

            yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })

            // 冻结命中后跳过记忆/画像重取（换话题重检索、画像文件更新都不再执行）
            const injectFrozen = injectSnapshots.has(sessionID)
            // 冻结后不再检索记忆，query 仅首轮定型需要（避免每轮死计算）
            const memoryQuery =
              injectFrozen || !lastUserMsg
                ? ""
                : lastUserMsg.parts
                    .filter((part) => part.type === "text")
                    .map((part) => (part as { text: string }).text)
                    .join(" ")
                    .slice(0, 500)
            const [skills, env, instructionResolved, mcpInstructions, memories, owner] = yield* Effect.all([
              sys.skills(agent),
              sys.environment(model),
              // 指令文件读取失败不应杀掉整轮会话：降级为空指令集继续。
              // （AGENTS.md/规则文件可能因权限、编码、临时锁而读失败，
              //  这只是少了提示词，不该让用户本轮对话直接失败。）
              instruction.system().pipe(
                Effect.catchCause(() => Effect.succeed({ files: [] as string[], paths: new Set<string>() })),
              ),
              sys.mcp(agent, session.permission),
              injectFrozen ? Effect.succeed(undefined) : sys.memory(memoryQuery, sessionID),
              injectFrozen ? Effect.succeed(undefined) : sys.userModel(),
            ])
            // 会话级冻结注入：首轮定型 date+画像+记忆，后续轮字节恒定。
            // 实时重算会改变第一条 user 消息字节，从注入点折断整段 prompt
            // 前缀缓存（实测断点集中在 162K-175K，即 tools+system+首条 user 处）。
            // date 不永久冻结：跨天单独滚动更新（跨天折断一次是原设计已接受的代价，
            // 见下方注入位注释），memories/owner 永久冻结。
            // 用本地时区而非 UTC（同 core/config/quota-alert.ts 的理由）：UTC 在东八区
            // 早 8 小时，当地 08:00 之前会把「今天」报成昨天，与用户看到的日历不一致。
            const today = new Date()
            const freshDate = `Today's date: ${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}\n`
            // 双读防 TOCTOU：取数窗口内快照若被 LRU 淘汰，本轮已跳过记忆重取、
            // compute 只能拿到空记忆——不持久化该快照，下轮按首轮重新定型。
            const staleFrozen = injectFrozen && !injectSnapshots.has(sessionID)
            const inject = freezeInject(
              injectSnapshots,
              sessionID,
              () => ({
                date: freshDate,
                memories:
                  [owner, memories].filter((part): part is string => !!part).join("\n\n") || undefined,
              }),
              freshDate,
              !staleFrozen,
            )
            // 结构化工具输出（read/grep/glob）的单条上限可按工具名覆盖。
            // 缓存命中率与幻觉率共用这一个旋钮，交由谷总按实测数据定夺。
            MessageV2.setToolTypeCaps((yield* config.get()).tool_output?.structured_caps)
            const modelMsgs = yield* MessageV2.toModelMessagesEffect(msgs, model, {
              toolOutputMaxChars: MessageV2.cacheFriendlyBudget(model.limit.context)?.maxPerChar,
              toolOutputMaxTotalChars: MessageV2.cacheFriendlyBudget(model.limit.context)?.maxTotalChars,
              // 日期/记忆前缀固定注入：追加到第一条 user 消息末尾，注入位置不逐轮游走，
              // 连续请求间前缀字节稳定（对齐 CH 99.9% 机制）
              injectDate: inject.date,
              injectMemories: inject.memories,
              // 用户文本上限：与聚合预算同档，限制病态大粘贴的每轮增量
              maxUserTextChars: MessageV2.cacheFriendlyBudget(model.limit.context)?.maxTotalChars,
            })
            const instructions = instructionResolved.files
            // Publish session.instructions with exactly the resolved instruction paths in play
            // (the same set `instruction.system()` used to build the prompt).
            // 发布已解析指令路径纯属可观测性记录，失败只告警，绝不影响本轮生成。
            yield* instruction
              .publishResolved(sessionID, instructionResolved.paths)
              .pipe(Effect.catchCause(() => Effect.void))
            buildStaticPrompt(skills)
            buildSemiStaticPrompt(env, mcpInstructions)
            buildDynamicPrompt(instructions)
            // 日期与记忆注入第一条 user 消息而非 system：DeepSeek 对 system 消息要求
            // 字节完全一致（任何位置变化都会使整个前缀缓存失效）；日期/记忆放 user
            // 前缀固定处（第一条 user 消息），跨天只影响该消息一次，不破坏后续轮次
            // 的历史前缀（对齐参考实现 CH 99.9% 机制：system 字节稳定是缓存命中的前提）。
            const format = lastUser.format ?? { type: "text" as const }
            const system = shardCache.buildSystem(format.type === "json_schema" ? [STRUCTURED_OUTPUT_SYSTEM_PROMPT] : [])
            const result = yield* handle.process({
              user: lastUser,
              agent,
              permission: session.permission,
              sessionID,
              parentSessionID: session.parentID,
              system,
              messages: [
                ...modelMsgs,
                ...(isLastStep ? [{ role: "assistant" as const, content: MAX_STEPS_PROMPT }] : []),
              ],
              tools,
              model,
              toolChoice: format.type === "json_schema" ? "required" : undefined,
              ...(escalatedOutputMax !== undefined ? { maxOutputTokensOverride: escalatedOutputMax } : {}),
            })

            if (structured !== undefined) {
              handle.message.structured = structured
              handle.message.finish = handle.message.finish ?? "stop"
              yield* sessions.updateMessage(handle.message)
              return "break" as const
            }

            const finished = handle.message.finish && !["tool-calls", "unknown"].includes(handle.message.finish)
            if (finished && !handle.message.error) {
              // Surface any content-filter finish (e.g. Anthropic stop_reason:
              // refusal) as an error. These turns may have produced no visible
              // output at all — previously the session went idle silently — or
              // partial text that was cut off by the provider's filter.
              if (handle.message.finish === "content-filter") {
                handle.message.error = new SessionV1.ContentFilterError({
                  message: "The response was blocked by the provider's content filter",
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                yield* events.publish(Session.Event.Error, { sessionID, error: handle.message.error })
                return "break" as const
              }
              if (format.type === "json_schema") {
                handle.message.error = new SessionV1.StructuredOutputError({
                  message: "Model did not produce structured output",
                  retries: 0,
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                return "break" as const
              }
            }

            if (result === "stop") return "break" as const
            if (result === "compact") {
              if (SessionCompaction.consecutiveCompactionFailures(msgs) >= SessionCompaction.MAX_CONSECUTIVE_COMPACTION_FAILURES) {
                handle.message.error = new SessionV1.ContextOverflowError({
                  message: "Auto-compaction disabled after repeated failures",
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                yield* events.publish(Session.Event.Error, { sessionID, error: handle.message.error })
                return "break" as const
              }
              yield* captureBeforeCompress(msgs, lastUser)
              yield* compaction.create({
                sessionID,
                agent: lastUser.agent,
                model: lastUser.model,
                auto: true,
                overflow: !handle.message.finish,
              })
            }
            // 连续空转保护：仅当工具调用轮既无可见文本、又出现工具失败/被拒或与
            // 历史完全重复时才计为空转。避免把「思考 + 成功执行工具」的正常工作流
            // （Compose/DeepSeek 等工具轮通常不输出 text）误判为无进展。
            const parts = yield* MessageV2.parts(handle.message.id).pipe(
              Effect.provideService(Database.Service, database),
            )
            const stallLimit =
              (yield* config.get()).llm?.max_consecutive_tool_only_steps ?? MAX_CONSECUTIVE_TOOL_ONLY_STEPS
            const signatures = toolSignatures(parts)
            const isStalled = isStalledToolOnlyStep({
              finish: handle.message.finish,
              parts,
              historySignatures: new Set(recentToolRounds.flat()),
            })
            consecutiveToolOnlySteps = isStalled ? consecutiveToolOnlySteps + 1 : 0
            recentToolRounds = [...recentToolRounds.slice(-(TOOL_REPEAT_HISTORY_ROUNDS - 1)), signatures]
            if (stallLimit > 0 && consecutiveToolOnlySteps >= stallLimit) {
              yield* Effect.logWarning("stall guard triggered", {
                "session.id": sessionID,
                messageID: handle.message.id,
                consecutive: consecutiveToolOnlySteps,
              })
              handle.message.error = new NamedError.Unknown({
                message: `Repeated tool calls produced no visible progress after ${stallLimit} steps`,
              }).toObject()
              yield* sessions.updateMessage(handle.message)
              yield* events.publish(Session.Event.Error, { sessionID, error: handle.message.error })
              return "break" as const
            }
            return "continue" as const
          }).pipe(
            Effect.ensuring(instruction.clear(handle.message.id)),
            Effect.onInterrupt(() => finalizeInterruptedAssistant),
          )
          // With an active goal, ask the independent judge (asynchronously) whether
          // the condition is now met. Failures never block the loop.
          if (goal.get(sessionID)) {
            yield* Effect.promise(() => goal.evaluate({ sessionID })).pipe(
              Effect.ignore,
              Effect.forkIn(scope),
            )
            // A-1（对标指标 16 · 目标漂移控制）：判官异步评估，其裁决在下一轮生效。
            // 此前这里只 fork 不看结果，bumpReact 也无人调用，导致 goal 永远停不下来。
            const react = goal.bumpReact(sessionID)
            const action = Goal.decideGoalAction(goal.get(sessionID))
            if (action.kind !== "continue") {
              yield* Effect.logInfo("goal converged", {
                "session.id": sessionID,
                kind: action.kind,
                react,
              })
              break
            }
            // P0-2 goal 闭环：fail 裁决此前只发 TUI 事件、模型不可见（裁决不生效）。
            // 将理由作为合成 text part 挂到本轮 assistant 消息尾部（对齐 reminders.ts
            // 的 assistant 尾注范式），下一轮请求随消息重建进入上下文。按 reason 去重，
            // 防 judge 慢返回时旧裁决重复刷屏。
            const goalState = goal.get(sessionID)
            const verdict = goalState?.lastVerdict
            if (
              verdict &&
              !verdict.ok &&
              !verdict.error &&
              verdict.reason &&
              injectedGoalFeedback !== verdict.reason
            ) {
              injectedGoalFeedback = verdict.reason
              yield* sessions
                .updatePart({
                  id: PartID.ascending(),
                  messageID: handle.message.id,
                  sessionID,
                  type: "text",
                  text: `[goal 判官复核] 目标「${goalState.condition}」尚未达成。理由：${verdict.reason}`,
                  synthetic: true,
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("goal feedback injection failed", { cause }).pipe(Effect.asVoid),
                  ),
                )
            }
          }
          // P1-6 会话结束自动记忆：对话结束时萃取关键事实写入跨会话记忆，失败不影响主流程。
          const shouldExtractMemory = shouldExtract(step, DEFAULT_EXTRACTION_CONFIG)
          if (shouldExtractMemory) {
            yield* Effect.gen(function* () {
              const recent = msgs
                .slice(-10)
                .map(
                  (m) =>
                    `${String(m.info.role)}: ${(m.parts ?? [])
                      .filter((p) => p.type === "text")
                      .map((p) => (p as { readonly text?: string }).text ?? "")
                      .join("")}`,
                )
                .join("\n")
              if (!recent.trim()) return
              const existing = yield* Effect.promise(() => readMemories())
              const extractionPrompt = formatExtractionPrompt(recent, existing)
              // 用会话自身 provider 的小模型做抽取，避免硬编码模型随目录变更失效。
              // 历史 bug：此处写死 DEFAULT_EXTRACTION_CONFIG.model（deepseek/deepseek-chat），
              // 服务商目录改名后每 3 步自动记忆抽取即 provider.getModel().orDie 抛出
              // 不可捕获的 defect，绕过外层 Effect.catch，整轮 prompt 500 → TUI 弹
              // 「发送提示词失败」。改为：优先会话 provider 的小模型，退化为会话当前模型；
              // 都取不到就静默跳过抽取，绝不影响主流程。
              const fallback = yield* provider
                .getModel(lastUser.model.providerID, lastUser.model.modelID)
                .pipe(Effect.option)
              const model =
                (yield* provider.getSmallModel(lastUser.model.providerID)) ??
                (Option.isSome(fallback) ? fallback.value : undefined)
              if (!model) {
                yield* Effect.logWarning("memory extraction skipped: no model available", { "session.id": sessionID })
                return
              }
              // llm.stream 要求完整的 Agent.Info，这里取会话当前 agent；取不到同样静默跳过。
              const extractionAgent = yield* agents.get(lastUser.agent)
              if (!extractionAgent) {
                yield* Effect.logWarning("memory extraction skipped: agent not found", {
                  "session.id": sessionID,
                  agent: lastUser.agent,
                })
                return
              }
              let raw = ""
              // 抽取文本累积长度上限：防止模型异常输出超大文本导致内存暴涨。
              // 超过上限后停止读取，已累积内容仍可用于后续解析。
              const MAX_EXTRACT_CHARS = 64 * 1024
              yield* Stream.runForEach(
                llm.stream({
                  user: lastUser,
                  agent: extractionAgent,
                  sessionID,
                  parentSessionID: undefined,
                  system: [],
                  // 抽取指令必须走 messages：StreamInput.user 是消息元信息（无 parts 字段），
                  // 旧代码把它塞进 user.parts 被静默丢弃，等于从未把抽取提示词发给模型。
                  messages: [{ role: "user", content: extractionPrompt }],
                  tools: {},
                  model,
                  toolChoice: undefined,
                }),
                (event) =>
                  Effect.sync(() => {
                    if (event.type === "text-delta") {
                      if (raw.length < MAX_EXTRACT_CHARS) raw += event.text
                    }
                  }),
              )
              const memories = parseExtractionResult(raw)
              const count = yield* persistExtractedMemories(memories)
              if (count > 0) {
                yield* Effect.logInfo("auto memory extracted", { "session.id": sessionID, count })
              }
            }).pipe(Effect.catch(() => Effect.void))
          }
          if (outcome === "break") break
          continue
        }

          yield* compaction.prune({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope))
        // 任务结束自动快照：在影子仓库生成一个不碰 HEAD 的可回滚 commit。
        // 失败或无变更时 commitTaskEnd 返回 undefined，忽略即可，绝不影响任务收尾。
        yield* snapshot.commitTaskEnd("任务结束自动快照").pipe(Effect.ignore)
        return yield* (lastAssistant(sessionID) as Effect.Effect<SessionV1.WithParts, never, never>)
      },
    )

    const loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts> = Effect.fn("SessionPrompt.loop")(function* (
      input: LoopInput,
    ) {
      return yield* state.ensureRunning(input.sessionID, lastAssistant(input.sessionID), runLoop(input.sessionID) as Effect.Effect<SessionV1.WithParts, never, never>)
    })

    const shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError> = Effect.fn(
      "SessionPrompt.shell",
    )(function* (input: ShellInput) {
      const ready = yield* Latch.make()
      return yield* state.startShell(input.sessionID, lastAssistant(input.sessionID), shellImpl(input, ready), ready)
    })

    const command = Effect.fn("SessionPrompt.command")(function* (input: CommandInput) {
      yield* Effect.logInfo("command", {
        "session.id": input.sessionID,
        command: input.command,
        agent: input.agent,
      })
      // Built-in /goal command: set or clear the session stop-condition goal.
      if (input.command === "goal") {
        const raw = input.arguments.match(argsRegex) ?? []
        const args = raw.map((arg) => arg.replace(quoteTrimRegex, ""))
        const condition = args.join(" ").trim()
        if (condition) {
          const instanceCtx = yield* InstanceState.context
          yield* Effect.promise(() => goal.set(input.sessionID, condition, instanceCtx.directory))
        } else {
          yield* Effect.promise(() => goal.clear(input.sessionID))
        }
        return yield* lastAssistant(input.sessionID)
      }
      const cmd = yield* commands.get(input.command)
      if (!cmd) {
        const available = (yield* commands.list()).map((c) => c.name)
        const hint = available.length ? ` Available commands: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Command not found: "${input.command}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const agentName = cmd.agent ?? input.agent

      const raw = input.arguments.match(argsRegex) ?? []
      const args = raw.map((arg) => arg.replace(quoteTrimRegex, ""))
      const templateCommand = yield* Effect.promise(async () => cmd.template)

      const placeholders = templateCommand.match(placeholderRegex) ?? []
      let last = 0
      for (const item of placeholders) {
        const value = Number(item.slice(1))
        if (value > last) last = value
      }

      const withArgs = templateCommand.replaceAll(placeholderRegex, (_, index) => {
        const position = Number(index)
        const argIndex = position - 1
        if (argIndex >= args.length) return ""
        if (position === last) return args.slice(argIndex).join(" ")
        return args[argIndex] ?? ""
      })
      const usesArgumentsPlaceholder = templateCommand.includes("$ARGUMENTS")
      let template = withArgs.replaceAll("$ARGUMENTS", input.arguments)

      if (placeholders.length === 0 && !usesArgumentsPlaceholder && input.arguments.trim()) {
        template = template + "\n\n" + input.arguments
      }

      const shellMatches = ConfigMarkdown.shell(template)
      if (shellMatches.length > 0) {
        const cfg = yield* config.get()
        const sh = Shell.preferred(cfg.shell) ?? ""
        const results = yield* Effect.promise(() =>
          Promise.all(
            shellMatches.map(async ([, cmd]) => (await Process.text([cmd ?? ""], { shell: sh, nothrow: true })).text),
          ),
        )
        let index = 0
        // 回调返回 undefined 时 String.replace 会注入字面量 "undefined"，
        // 匹配数与结果数不一致时必须给出空串而不是把 "undefined" 写进提示词。
        template = template.replace(bashRegex, () => results[index++] ?? "")
      }
      template = template.trim()

      const taskModel = yield* Effect.gen(function* () {
        if (cmd.model) return Provider.parseModel(cmd.model)
        if (cmd.agent) {
          const cmdAgent = yield* agents.get(cmd.agent)
          if (cmdAgent?.model) return cmdAgent.model
        }
        if (input.model) return Provider.parseModel(input.model)
        return yield* currentModel(input.sessionID)
      })

      // 这里只做存在性校验（结果不参与后续逻辑）。会话模型可能已从目录消失，
      // 校验失败不该让整条斜杠命令 500——交给 prompt 的兜底链路处理即可。
      yield* getModel(taskModel.providerID, taskModel.modelID, input.sessionID, false).pipe(
        Effect.catchCause(() =>
          Effect.logWarning("command model missing; deferred to prompt fallback", {
            "session.id": input.sessionID,
            model: `${taskModel.providerID}/${taskModel.modelID}`,
          }),
        ),
      )

      const agent = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!agent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const templateParts = yield* resolvePromptParts(template)
      // 非绝对 URL（模板变量拼接结果等）会让 new URL 抛错并中断整条命令处理。
      const isFileURL = (url: string | undefined): boolean => {
        if (!url) return false
        try {
          return new URL(url).protocol === "file:"
        } catch {
          return false
        }
      }
      const inputFiles = new Set(
        input.parts?.filter((part) => isFileURL(part.url)).map((part) => fileURLToPath(part.url)),
      )
      const uniqueTemplateParts = templateParts.filter(
        (part) => part.type !== "file" || !inputFiles.has(fileURLToPath(part.url)),
      )
      const isSubtask = (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
      const parts = isSubtask
        ? [
            {
              type: "subtask" as const,
              agent: agent.name,
              description: cmd.description ?? "",
              command: input.command,
              model: { providerID: taskModel.providerID, modelID: taskModel.modelID },
              prompt: (templateParts.find((y) => y.type === "text") as { text: string } | undefined)?.text ?? "",
            },
          ]
        : [...uniqueTemplateParts, ...(input.parts ?? [])]

      const userAgent = isSubtask ? (input.agent ?? (yield* agents.defaultInfo()).name) : agent.name
      const userModel = isSubtask
        ? input.model
          ? Provider.parseModel(input.model)
          : yield* currentModel(input.sessionID)
        : taskModel

      yield* plugin.trigger(
        "command.execute.before",
        { command: input.command, sessionID: input.sessionID, arguments: input.arguments },
        { parts },
      )

      const result = yield* prompt({
        sessionID: input.sessionID,
        messageID: input.messageID,
        model: userModel,
        agent: userAgent,
        parts,
        variant: input.variant,
      })
      yield* events.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: result.info.id,
      })
      return result
    })

    // ─── Cron 触发循环 ─────────────────────────────────────────
    // schedule_cron 创建的任务在此消费：每 30s 轮询到期任务，把 prompt 投递
    // 到任务所属会话，成功后 markFired（one-shot 删除 / recurring 推进）。
    // 放在 Prompt 层而非 Cron 工具层，是为了直接复用本 layer 的 prompt 函数，
    // 避免工具层反向依赖会话层形成环。
    const cronScheduler = yield* CronSchedulerService
    const cronTick = Effect.gen(function* () {
      const tasks = yield* cronScheduler.list()
      const now = Date.now()
      for (const task of tasks) {
        if (task.nextRun > now) continue
        yield* Effect.gen(function* () {
          // CronTask.sessionID 持久化为普通 string，此处按会话层契约打品牌。
          const sessionID = SessionID.make(task.sessionID)
          const info = yield* sessions.get(sessionID).pipe(Effect.ignore)
          if (info === undefined) {
            // R1-4 修复：remove 失败（并发场景下正常）vs 会话不存在（异常情况）
            // 分开两个日志级别，避免误诊 remove 的并发失败为 bug
            // Effect 的失败不会同步抛到 JS catch：必须用 Effect 的失败通道判断成败，
            // 否则 removeFailed 恒为 false，失败原因被完全吞掉。
            const removeFailed = yield* cronScheduler.remove(task.id).pipe(
              Effect.as(false),
              Effect.catchCause(() => Effect.succeed(true)),
            )
            if (removeFailed) {
              yield* Effect.logWarning("cron task session missing, remove failed", { id: task.id })
            } else {
              yield* Effect.logError("cron task target session missing, task removed", {
                id: task.id,
                sessionID: task.sessionID,
                cron: task.cron,
              })
            }
            return
          }
          const shortId = task.id.length > 12 ? task.id.slice(-8) : task.id
          let promptText = `[定时任务 ${shortId}] ${task.prompt}`
          // P1-4 修复：scratchpad/lastOutput 长度截断，避免 LLM API 拒绝超长输入
          const trunc = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n... [truncated ${s.length - n} chars]` : s)
          if (task.continuity && task.lastOutput) {
            promptText += `\n\n[上次执行输出]\n${trunc(task.lastOutput, 4000)}`
          }
          if (task.scratchpad) {
            promptText += `\n\n[任务便签]\n${trunc(task.scratchpad, 2000)}`
          }
          // P0-3 改造：每个 fire 流程封装为独立 fireEffect，统一 catchCause 后
          // forkScoped 异步执行，避免一个任务卡住整个 30s tick 窗口。失败只
          // 记录到日志，不前进 nextRun（one-shot 保留到用户显式 cancel；recurring 重试）。
          // P0-4：lastOutput 跨任务累计用户备注，不在本层写入 promptText。
          const fireEffect = Effect.gen(function* () {
            yield* prompt({
              sessionID,
              parts: [{ type: "text", text: promptText }],
            })
            yield* cronScheduler.markFired(task.id)
            yield* Effect.logInfo("cron task fired", { id: task.id })
          }).pipe(
            Effect.catchCause((cause: Cause.Cause<unknown>) =>
              Effect.logError("cron task fire failed, will retry next tick", {
                id: task.id,
                sessionID: task.sessionID,
                cause,
              }),
            ),
          )
          yield* fireEffect.pipe(Effect.forkScoped)
        }).pipe(Effect.ignore)
      }
    })
    yield* cronTick
      .pipe(
        Effect.catchCause((cause) => Effect.logWarning("cron tick failed", { cause })),
        Effect.andThen(Effect.sleep("30 seconds")),
        Effect.forever,
        Effect.forkScoped,
      )
      .pipe(Effect.ignore)

    return Service.of({
      cancel,
      prompt,
      loop,
      shell,
      command,
      resolvePromptParts,
    })
  }),
)

const ModelRef = Schema.Struct({
  providerID: ProviderV2.ID,
  modelID: ModelV2.ID,
})

export const PromptInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  model: Schema.optional(ModelRef),
  agent: Schema.optional(Schema.String),
  noReply: Schema.optional(Schema.Boolean),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
  }),
  format: Schema.optional(SessionV1.Format),
  system: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  parts: Schema.Array(
    Schema.Union([
      SessionV1.TextPartInput,
      SessionV1.FilePartInput,
      SessionV1.AgentPartInput,
      SessionV1.SubtaskPartInput,
    ]).annotate({ discriminator: "type" }),
  ),
})
export type PromptInput = Schema.Schema.Type<typeof PromptInput>

export class LoopInput extends Schema.Class<LoopInput>("SessionPrompt.LoopInput")({
  sessionID: SessionID,
}) {}

export const ShellInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  agent: Schema.String,
  model: Schema.optional(ModelRef),
  command: Schema.String,
})
export type ShellInput = Schema.Schema.Type<typeof ShellInput>

export const CommandInput = Schema.Struct({
  messageID: Schema.optional(MessageID),
  sessionID: SessionID,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  arguments: Schema.String,
  command: Schema.String,
  variant: Schema.optional(Schema.String),
  // Inlined (no identifier annotation) to keep the original SDK output — the
  // PromptInput call site below references FilePartInput by ref via the
  // Schema export in message-v2.ts.
  parts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          id: Schema.optional(PartID),
          type: Schema.Literal("file"),
          mime: Schema.String,
          filename: Schema.optional(Schema.String),
          url: Schema.String,
          source: Schema.optional(SessionV1.FilePartSource),
        }),
      ]).annotate({ discriminator: "type" }),
    ),
  ),
})
export type CommandInput = Schema.Schema.Type<typeof CommandInput>

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): AITool {
  // Remove $schema property if present (not needed for tool input)
  const { $schema: _, ...toolSchema } = input.schema

  return tool({
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    inputSchema: jsonSchema(toolSchema as JSONSchema7),
    async execute(args) {
      // AI SDK validates args against inputSchema before calling execute()
      input.onSuccess(args)
      return {
        output: "Structured output captured successfully.",
        title: "Structured Output",
        metadata: { valid: true },
      }
    },
    toModelOutput({ output }) {
      return {
        type: "text",
        value: output.output,
      }
    },
  })
}
const bashRegex = /!`([^`]+)`/g
// Match [Image N] as single token, quoted strings, or non-space sequences
const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
const placeholderRegex = /\$(\d+)/g
const quoteTrimRegex = /^["']|["']$/g

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    SessionStatus.node,
    Session.node,
    Agent.node,
    Provider.node,
    SessionProcessor.node,
    SessionCompaction.node,
    Plugin.node,
    Command.node,
    Config.node,
    Permission.node,
    Hook.node,
    FSUtil.node,
    MCP.node,
    LSP.node,
    ToolRegistry.node,
    Truncate.node,
    Image.node,
    CrossSpawnSpawner.node,
    Instruction.node,
    SessionRunState.node,
    SessionRevert.node,
    SessionSummary.node,
    SystemPrompt.node,
    LLM.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
    Database.node,
    Snapshot.node,
    CronScheduler.node,
  ],
})

export * as SessionPrompt from "./prompt"
