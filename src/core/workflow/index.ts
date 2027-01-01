export * as WorkflowV2 from "./index"

import { Cause, Context, Duration, Effect, Layer, Schema, Scope } from "effect"
import { eq } from "drizzle-orm"
import {
  WorkflowRun as WorkflowRunSchema,
  WorkflowRunStep as WorkflowRunStepSchema,
  type WorkflowDef,
  type WorkflowRun,
  type WorkflowRunStep,
  type WorkflowStepDef,
} from "@gyccode/schema/workflow"
import { logError } from "../observability/log-error"
import { DefinitionError, parseDefinition, transitionAfterStep } from "./state"
import { Database } from "../database/database"
import { SessionDurable } from "@gyccode/schema/durable-event-manifest"
import { SessionV2, type SessionSchema } from "../session"
import { EventV2 } from "../event"
import { FSUtil } from "../fs-util"
import { Global } from "../global"
import { makeGlobalNode } from "../effect/app-node"
import { Identifier } from "../util/identifier"
import { Glob } from "../util/glob"
import { WorkflowRunTable } from "./sql"

/**
 * 工作流编排引擎（Workflow V2）
 *
 * 定位：Compose / Spec / Solo 融合编排的核心状态机。
 * - 定义来源：项目 `.gyccode/workflows/*.json|jsonc` 与全局配置目录 `workflows/`
 * - 执行模型：每个步骤向关联会话发送一次 prompt，轮询会话空闲后依据
 *   `session.next.step.failed` 事件判定成败；支持 retry 与 onFailure 跳转
 * - 持久化：`workflow_run` 表（步骤状态机 JSON），进程内 fiber 驱动
 * - Skill 集成：agent 类型映射到对应 Skill，executeStep 自动注入 Skill 内容到 prompt
 */

/** P0 修复：步骤超时可配置（默认 30 分钟，可通过环境变量调整） */
const STEP_TIMEOUT = Duration.minutes(
  Number(process.env.GYCCODE_WORKFLOW_STEP_TIMEOUT_MINUTES) || 30,
)

/** P0 修复：agent 类型 → Skill 名称映射，用于 executeStep 自动注入 Skill 内容 */
const AGENT_SKILL_MAP: Record<string, string> = {
  plan: "compose:plan",
  tdd: "compose:tdd",
  build: "compose:tdd",
  review: "compose:review",
  debug: "compose:debug",
  verify: "compose:verify",
  execute: "compose:execute",
  brainstorm: "compose:brainstorm",
}
/** 空闲轮询间隔 */
const POLL_INTERVAL = Duration.millis(800)
/** 摘要截断长度 */
const SUMMARY_MAX = 2000

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Workflow.NotFoundError", {
  id: Schema.String,
}) {}

import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import type { SqlError } from "effect/unstable/sql/SqlError"

export type Error = NotFoundError | DefinitionError | FSUtil.Error | EffectDrizzleQueryError | SqlError

export interface Interface {
  /** 列出指定目录可用的工作流定义 */
  readonly defs: (directory: string) => Effect.Effect<WorkflowDef[], Error>
  /** 读取单个工作流定义 */
  readonly def: (name: string, directory: string) => Effect.Effect<WorkflowDef | undefined, Error>
  /** 启动一次工作流运行（立即开始执行首个步骤） */
  readonly start: (input: { workflow: string; sessionID: string; directory: string }) => Effect.Effect<WorkflowRun, Error>
  /** 查询一次运行 */
  readonly get: (runID: string) => Effect.Effect<WorkflowRun | undefined, Error>
  /** 列出运行（可按目录过滤） */
  readonly list: (directory?: string) => Effect.Effect<WorkflowRun[], Error>
  /** 终止运行 */
  readonly abort: (runID: string) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/v2/Workflow") {}

/** 进程内活跃驱动集合（runID），用于避免重复拉起与进程退出清理 */
const activeDrivers = new Set<string>()

/** 已请求中止的 run（runID）。executeStep 轮询据此立即退出，
 *  否则 abort 要等当前步骤超时（默认 30 分钟）才生效。 */
const abortedRuns = new Set<string>()

const loadFromDir = (dir: string, fs: FSUtil.Interface) =>
  Effect.gen(function* () {
    const exists = yield* fs.existsSafe(dir)
    if (!exists) return [] as WorkflowDef[]
    const files = yield* Effect.promise(() => Glob.scan(join2(dir, "*.json"))).pipe(Effect.orElseSucceed(() => [] as string[]))
    const jsonc = yield* Effect.promise(() => Glob.scan(join2(dir, "*.jsonc"))).pipe(Effect.orElseSucceed(() => [] as string[]))
    const result: WorkflowDef[] = []
    for (const file of [...files, ...jsonc]) {
      const name = file.split(/[\\/]/).pop()!.replace(/\.(jsonc?|yaml|yml)$/i, "")
      const text = yield* fs.readFileStringSafe(file)
      if (text === undefined) continue
      const def = yield* parseDefinition(name, text).pipe(Effect.orElseSucceed(() => undefined))
      if (def) result.push(def)
    }
    return result
  })

function join2(dir: string, pattern: string) {
  return dir.endsWith("/") ? dir + pattern : dir + "/" + pattern
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const sessions = yield* SessionV2.Service
    const fs = yield* FSUtil.Service
    const configDir = Global.Path.config
    // 驱动 fiber 必须挂在服务层 scope 上（而非调用方请求 fiber），
    // 否则 HTTP 请求结束 / CLI 调用返回即被中断，运行永远停在 pending。
    const scope = yield* Scope.Scope

    const loadDefs = (directory: string) =>
      Effect.gen(function* () {
        const defs: WorkflowDef[] = []
        for (const dir of [join2(directory.replaceAll("\\", "/"), ".gyccode/workflows"), join2(configDir.replaceAll("\\", "/"), "workflows")]) {
          defs.push(...(yield* loadFromDir(dir, fs)))
        }
        const seen = new Set<string>()
        return defs.filter((d) => (seen.has(d.name) ? false : (seen.add(d.name), true)))
      })

    const loadDef = (name: string, directory: string) =>
      loadDefs(directory).pipe(Effect.map((defs) => defs.find((d) => d.name === name)))

    const updateRun = (
      runID: string,
      patch: Partial<Pick<WorkflowRun, "status" | "currentStepIndex" | "steps" | "error" | "timeUpdated">>,
    ) => {
      const { steps, ...rest } = patch
      // P1 修复：使用事务确保原子性，防止并发 update 间的部分写入
      return db.transaction((tx) =>
        tx
          .update(WorkflowRunTable)
          .set({ ...rest, time_updated: Date.now(), ...(steps !== undefined && { steps: [...steps] }) })
          .where(eq(WorkflowRunTable.id, runID))
          .run(),
      )
    }

    const readRun = (runID: string) =>
      db.select().from(WorkflowRunTable).where(eq(WorkflowRunTable.id, runID)).limit(1).pipe(
        Effect.map((rows) => (rows.length > 0 ? decodeRun(rows[0]!) : undefined)),
        Effect.orDie,
      )

    const stepFailedSince = (sessionID: string, after: number): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        // 分页回读：单页 limit=1000 可能截断，失败事件若落在第 1001 条之后会被漏检
        let cursorAfter = after
        for (;;) {
          const result = yield* EventV2.readAggregate(db, {
            aggregateID: sessionID,
            after: cursorAfter,
            limit: 1000,
            manifest: SessionDurable,
          })
          if (result.events.some((item) => item.type === "session.next.step.failed")) return true
          if (!result.hasMore) return false
          const last = result.events.at(-1)
          if (!last?.durable) return false
          cursorAfter = last.durable.seq
        }
      }).pipe(Effect.orElseSucceed(() => false))

    const lastAssistantSummary = (sessionID: string) =>
      sessions.context(sessionID as SessionSchema.ID).pipe(
        Effect.map((messages) => {
          for (let i = messages.length - 1; i >= 0; i--) {
            const message = messages[i]!
            if (message.type !== "assistant") continue
            const parts = message.content as ReadonlyArray<{ type: string; text?: unknown }>
            let text = ""
            for (const part of parts) {
              if (part.type === "text" && typeof part.text === "string") {
                text += part.text
              }
            }
            if (text.length > SUMMARY_MAX) text = text.slice(0, SUMMARY_MAX)
            if (text.length > 0) return text.slice(0, SUMMARY_MAX)
          }
          return ""
        }),
        Effect.orElseSucceed(() => ""),
      )

    const executeStep = (run: WorkflowRun, step: WorkflowStepDef) =>
      Effect.gen(function* () {
        const cursor = yield* EventV2.latestSequence(db, run.sessionID)
        const stepIndex = run.currentStepIndex
        const nextSteps = run.steps.map((s, i) =>
          i === stepIndex ? new WorkflowRunStepSchema({ ...s, status: "running", timeStarted: Date.now() }) : s,
        )
        yield* updateRun(run.id, { steps: nextSteps })

        // P0 修复：agent 字段映射到 Skill，executeStep 自动注入 Skill 引用到 prompt
        const skillRef = step.agent ? AGENT_SKILL_MAP[step.agent] : undefined
        const skillHeader = skillRef ? `\n[使用 Skill: ${skillRef}]\n` : ""
        const promptText = [
          skillHeader,
          step.prompt,
          step.verify ? `\n\n验证要求：${step.verify}\n完成后请说明验证结论与结果摘要。` : "",
        ].join("")
        yield* sessions.prompt({ sessionID: run.sessionID as SessionSchema.ID, prompt: { text: promptText } })

        const deadline = Date.now() + Duration.toMillis(STEP_TIMEOUT)
        // P0 修复：session 存活健康检查，防止永久等待
        // prompt 只做 Admitted（不阻塞），因此轮询是唯一的完成检测手段：
        // - 观察到 session 活跃过、再变为不活跃 → 本步骤完成
        // - 从未活跃且连续 N 次不活跃 → 视为死机（此时才判定失败）
        let inactiveCount = 0
        let sawActive = false
        // 事件序游标：runner 每完成一段 LLM 输出/工具调用都会写入 durable 事件，
        // 事件序前进说明该 session 正在正常工作。
        let lastSequence = cursor
        const INACTIVE_WARN_THRESHOLD = 5 // 连续 5 次轮询无活跃且无事件推进，认为可能死机

        for (;;) {
          const active = yield* (sessions.active as Effect.Effect<ReadonlySet<string>>) as Effect.Effect<Set<string>>
          if (abortedRuns.has(run.id)) {
            return { ok: false as const, error: `步骤 ${step.name} 已取消（工作流已中止）`, summary: "" }
          }
          // 活跃信号 = session 在跑 或 事件序正在推进。
          // 不能只看 active 集合：prompt 的 wake 注册与 executeStep 轮询启动之间
          // 存在竞态窗口——快速步骤（几秒内完成）的首轮轮询可能恰在 wake 生效前，
          // 若按「从未活跃计 5 次」判死机，会被正常快速步骤误杀。
          const latest = yield* EventV2.latestSequence(db, run.sessionID)
          if (active.has(run.sessionID) || latest !== lastSequence) {
            sawActive = true
            inactiveCount = 0 // 活跃或事件推进，重置计数
            lastSequence = latest
          } else {
            const failed = yield* stepFailedSince(run.sessionID, cursor)
            if (failed) {
              return { ok: false as const, error: `步骤 ${step.name} 执行失败（检测到步骤失败事件）`, summary: "" }
            }
            if (sawActive) {
              // 活跃过 → 现在空闲且事件序已稳定，说明本次 prompt 已跑完
              const summary = yield* lastAssistantSummary(run.sessionID)
              return { ok: true as const, summary }
            }
            inactiveCount++
            // 死机检测：prompt 已投递但 session 始终没跑起来
            if (inactiveCount >= INACTIVE_WARN_THRESHOLD) {
              yield* Effect.sync(() => logError("core.workflow", new Error("Workflow session never became active, marking step as failed"), {
                runID: run.id,
                step: step.name,
                inactiveCount,
                threshold: INACTIVE_WARN_THRESHOLD,
              }))
              return {
                ok: false as const,
                error: `步骤 ${step.name} 失败：session 失活超过 ${INACTIVE_WARN_THRESHOLD} 次轮询未检测到失败事件`,
                summary: "",
              }
            }
          }
          if (Date.now() > deadline) {
            return {
              ok: false as const,
              error: `步骤 ${step.name} 执行超时（${Duration.toMillis(STEP_TIMEOUT) / 60000} 分钟）`,
              summary: "",
            }
          }
          yield* Effect.sleep(POLL_INTERVAL)
        }
      })

    /** 驱动一次运行直至结束（进程内 fiber） */
    const drive = (runID: string) =>
      Effect.gen(function* () {
        try {
          for (;;) {
            const run = yield* readRun(runID)
            if (!run || run.status !== "running") return
            const def = yield* loadDef(run.workflow, run.directory)
            if (!def) {
              yield* updateRun(runID, { status: "failed", error: `工作流定义不存在: ${run.workflow}` })
              return
            }
            const index = run.currentStepIndex
            if (index >= def.steps.length) {
              yield* updateRun(runID, { status: "done", currentStepIndex: index })
              return
            }
            const stepDef = def.steps[index]!
            const outcome = yield* executeStep(run, stepDef)
            const transition = transitionAfterStep({ steps: run.steps, index, stepDef, def, outcome })
            const transitionSteps: WorkflowRunStep[] = []
            for (const step of transition.steps) {
              transitionSteps.push(step)
            }
            // steps 与 currentStepIndex 必须一次事务原子提交：分两次写时，
            // 若 drive 在两步之间被中断/崩溃，DB 里 steps 已含新标记但索引未推进
            // （或反之），重启后 currentStepIndex 回退导致步骤重复执行
            // （或状态与实际执行错位）。retry 原地重试不改索引，仅写 steps。
            if (transition.kind === "next" || transition.kind === "jump") {
              yield* updateRun(runID, {
                steps: transitionSteps,
                currentStepIndex: transition.currentStepIndex,
              })
              continue
            }
            if (transition.kind === "retry") {
              yield* updateRun(runID, { steps: transitionSteps })
              continue
            }
            // 已中止的 run 不应被失败状态覆盖（abort 先写入 aborted）：
            // 仅在当前仍是 running 时才同事务写入 failed，否则只落 steps
            const latest = yield* readRun(runID)
            if (latest?.status === "running") {
              yield* updateRun(runID, { steps: transitionSteps, status: "failed", error: transition.error })
            } else {
              yield* updateRun(runID, { steps: transitionSteps })
            }
            return
          }
        } finally {
          activeDrivers.delete(runID)
          abortedRuns.delete(runID)
        }
      })

    return Service.of({
      defs: (directory: string): Effect.Effect<WorkflowDef[], Error> => loadDefs(directory),
      def: (name: string, directory: string): Effect.Effect<WorkflowDef | undefined, Error> => loadDef(name, directory),
      start: ({ workflow, sessionID, directory }: { workflow: string; sessionID: string; directory: string }): Effect.Effect<WorkflowRun, Error> =>
        Effect.gen(function* () {
          const def = yield* loadDef(workflow, directory)
          if (!def) return yield* Effect.fail(new DefinitionError({ message: `工作流定义不存在: ${workflow}` }))
          const runID = `${workflow}-${Identifier.ascending()}`
          const run = new WorkflowRunSchema({
            id: runID,
            workflow,
            sessionID,
            directory,
            status: "running",
            currentStepIndex: 0,
            steps: def.steps.map((s) => new WorkflowRunStepSchema({ stepId: s.id, status: "pending", retries: 0 })),
            timeCreated: Date.now(),
            timeUpdated: Date.now(),
          })
          yield* db.insert(WorkflowRunTable).values([{
            id: run.id,
            workflow: run.workflow,
            session_id: run.sessionID,
            directory: run.directory,
            status: run.status,
            current_step_index: run.currentStepIndex,
            steps: [...run.steps],
          }])
          if (!activeDrivers.has(runID)) {
            activeDrivers.add(runID)
            yield* drive(runID).pipe(
              Effect.catchCause((cause) =>
                Effect.gen(function* () {
                  const latest = yield* readRun(runID).pipe(Effect.orElseSucceed(() => undefined))
                  if (latest?.status === "running") {
                    yield* updateRun(runID, { status: "failed", error: Cause.pretty(cause) }).pipe(
                      Effect.orElseSucceed(() => undefined),
                    )
                  }
                }),
              ),
              Effect.forkIn(scope, { startImmediately: true }),
            )
          }
          return run
        }),
      get: (runID: string): Effect.Effect<WorkflowRun | undefined, Error> => readRun(runID),
      list: (directory?: string): Effect.Effect<WorkflowRun[], Error> =>
        (directory
          ? db.select().from(WorkflowRunTable).where(eq(WorkflowRunTable.directory, directory))
          : db.select().from(WorkflowRunTable)
        ).pipe(Effect.map((rows) => rows.map((row) => decodeRun(row)))),
      abort: (runID: string): Effect.Effect<void, Error> =>
        Effect.gen(function* () {
          const run = yield* readRun(runID)
          if (!run) return yield* Effect.fail(new NotFoundError({ id: runID }))
          abortedRuns.add(runID)
          yield* updateRun(runID, { status: "aborted" })
          // 同步中断会话，让正在执行的步骤立即停下（否则要等步骤超时）
          yield* sessions.interrupt(run.sessionID as SessionSchema.ID).pipe(Effect.catch(() => Effect.void))
        }),
    })
  }),
)

const decodeRun = (row: typeof WorkflowRunTable.$inferSelect): WorkflowRun =>
  new WorkflowRunSchema({
    id: row.id,
    workflow: row.workflow,
    sessionID: row.session_id,
    directory: row.directory,
    status: row.status,
    currentStepIndex: row.current_step_index,
    steps: row.steps,
    ...(row.error === null ? {} : { error: row.error }),
    timeCreated: row.time_created,
    timeUpdated: row.time_updated,
  })

export const node = makeGlobalNode({
  service: Service,
  layer: layer.pipe(Layer.orDie),
  deps: [Database.node, SessionV2.node, EventV2.node, FSUtil.node],
})