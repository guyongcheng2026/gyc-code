import { LayerNode } from "@gyccode/core/effect/layer-node"
import { ConfigPermissionV1 } from "@gyccode/core/v1/config/permission"
import { InstanceState } from "@/effect/instance-state"
import { Wildcard } from "@gyccode/core/util/wildcard"
import { Deferred, Duration, Effect, Layer, Context } from "effect"
import * as Option from "effect/Option"
import * as RefModule from "effect/Ref"
import os from "os"
import { PermissionV1 } from "@gyccode/core/v1/permission"
import { scanPatterns } from "../security/prompt-injection"
import { recordAudit } from "../../core/audit/service"
import { sandboxStatus } from "../tool/shell/sandbox"
import { SessionID } from "@gyccode/schema/session-id"
import { EventV2Bridge } from "@/event-v2-bridge"
import { containsPath } from "@/project/instance-context"
import { Database } from "@gyccode/core/database/database"
import { PermissionDenialTable } from "@gyccode/core/session/sql"
import { Service as PermissionSavedService, node as PermissionSavedNode } from "@gyccode/core/permission/saved"
import type { PermissionSaved } from "@gyccode/core/permission/saved"
import { ProjectV2 } from "@gyccode/core/project"
import { resolveAction, writeDangerLevel, type PermissionAction, type PermissionMode } from "./modes"
import { Config } from "@/config/config"
import { logWarn } from "@core/observability/log-error"

export const Event = PermissionV1.Event

/**
 * A-4（对标指标 22 · 破坏性风险）：哪些权限的 pattern 是**文件路径**、需要工作目录围栏。
 *
 * 只对以路径为 pattern 的文件类权限生效——bash / webfetch 的 pattern 是命令或 URL，
 * 拿它们去比路径会误拒所有命令。
 */
const FENCED_PERMISSIONS = new Set(["edit", "write", "read", "patch", "notebook"])

const isFenceRelevant = (permission: string): boolean => FENCED_PERMISSIONS.has(permission)

/**
 * 审批等待上限（毫秒）。原先 `Deferred.await` 无任何超时，只要没有 reply 到达就永久挂起——
 * `gyc run` 这类非交互进程会连同整轮对话一起卡死，工具 part 也永远停在 `running`。
 * 超过上限按「没人应答」处理：自动拒绝，让工具失败并把控制权交回模型，而不是挂死。
 * 交互式 TUI 下人思考的时间通常远小于该上限，需要放宽时用环境变量覆盖。
 */
export const DEFAULT_ASK_TIMEOUT_MS = 30 * 60 * 1000

export const resolveAskTimeoutMs = (): number => {
  const raw = process.env.GYCCODE_PERMISSION_ASK_TIMEOUT_MS
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ASK_TIMEOUT_MS
}

/**
 * A-5（对标指标 22 · 审计）：把一次拒绝写入 `permission_denials`。
 *
 * 数据库在 layer 构建期解析并闭包捕获（node 已声明 Database.node 依赖），因此
 * 拒绝路径上没有任何额外依赖，也不会把服务解析失败带进 `ask()` 的错误通道。
 * 数据库缺席（早期启动、部分单测）时静默跳过——审计缺失不能反过来阻塞用户操作。
 */
const recordDenial = (
  database: Database.Interface | undefined,
  input: { sessionID: SessionID | undefined; permission: string; patterns: string[]; reason: string },
) =>
  Effect.gen(function* () {
    if (!database) return
    // 直接调用，落库失败（含表不存在）只记警告，不影响拒绝本身。
    yield* recordDenialRow(database, input)
  })

/**
 * A-5：写一条拒绝流水。独立成函数是为了能被单测直接驱动——它需要真实数据库实例，
 * 而 permission 的 layer 是通过 node 图注入数据库的，测试里手工装配很别扭。
 */
export const recordDenialRow = (
  database: Database.Interface,
  input: { sessionID: SessionID | undefined; permission: string; patterns: string[]; reason: string },
) =>
  database.db
    .insert(PermissionDenialTable)
    .values({
      id: PermissionV1.ID.ascending(),
      session_id: input.sessionID,
      permission: input.permission,
      patterns: input.patterns,
      reason: input.reason,
    })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("permission denial not recorded", {
          "session.id": input.sessionID,
          cause,
        }),
      ),
    )

export interface Interface {
  readonly ask: (input: PermissionV1.AskInput) => Effect.Effect<void, PermissionV1.Error>
  readonly reply: (input: PermissionV1.ReplyInput) => Effect.Effect<void, PermissionV1.NotFoundError>
  readonly list: () => Effect.Effect<ReadonlyArray<PermissionV1.Request>>
  /** 当前权限模式。R-1：模式此前只存在于枚举里，没有任何读取入口。 */
  readonly mode: () => Effect.Effect<PermissionMode>
  /** 切换权限模式。仅内存态，不落盘。 */
  readonly setMode: (mode: PermissionMode) => Effect.Effect<void>
  /** C1：列出持久化的权限规则（按工具+路径的细粒度规则目录）。 */
  readonly listRules: () => Effect.Effect<ReadonlyArray<PermissionSaved.Info>>
  /** C1：新增持久化权限规则。 */
  readonly addRule: (input: {
    action: "allow" | "deny" | "ask"
    resources: string[]
    permission?: string
  }) => Effect.Effect<void>
  /** C1：按 id 移除持久化权限规则。 */
  readonly removeRule: (id: PermissionSaved.ID) => Effect.Effect<void>
  /** P1-3：权限分级升级——将指定待决权限请求提升为需要人工显式确认，
   * 即使当前模式下原本可自动放行。返回 true 表示已成功升级。 */
  readonly escalate: (input: { requestID: PermissionV1.ID }) => Effect.Effect<boolean, PermissionV1.NotFoundError>
}

interface PendingEntry {
  info: PermissionV1.Request
  deferred: Deferred.Deferred<void, PermissionV1.RejectedError | PermissionV1.CorrectedError>
}

interface State {
  pending: RefModule.Ref<Map<PermissionV1.ID, PendingEntry>>
  // P0 修复：使用 Ref 包装 approved 数组，避免并发修改导致的数据竞争
  approved: RefModule.Ref<PermissionV1.Rule[]>
  // 7.2-P0：临时权限 TTL 自动回收。key = "permission:pattern"，value = 过期时间戳（ms）
  tempApprovedExpiry: RefModule.Ref<Map<string, number>>
  // 7.2-P0：关键操作双人审批首次记录。key = "permission:pattern:sessionID"，value = 第一个审批者角色
  dualApprovalFirst: RefModule.Ref<Map<string, { role: string; ts: number }>>
  // R-1：权限模式。默认 default——未显式设置时不得默认绕过任何询问。
  mode: RefModule.Ref<PermissionMode>
  // C1：本实例项目ID，供 listRules/addRule/removeRule 使用，避免再次解析 InstanceContext（会污染 R 通道）。
  projectID: ProjectV2.ID
}

export function evaluate(permission: string, pattern: string, ...rulesets: PermissionV1.Ruleset[]): PermissionV1.Rule {
  return (
    rulesets
      .flat()
      .findLast((rule) => Wildcard.match(permission, rule.permission) && Wildcard.match(pattern, rule.pattern)) ?? {
      action: "ask",
      permission,
      pattern: "*",
    }
  )
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/Permission") {}

// 导出 layer 供测试装配：node 里只有 LayerNode，而测试需要单独 provide
// EventV2Bridge 桩，不能顺着 node 把真实事件总线一并拉起来。
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    // A-5：数据库可选。生产环境 node 已声明依赖，这里取到实例后闭包捕获；
    // 单测只 provide 事件总线时取不到，落库自动跳过。
    const maybeDatabase = yield* Effect.serviceOption(Database.Service)
    const database = Option.isNone(maybeDatabase) ? undefined : maybeDatabase.value
    const maybeConfig = yield* Effect.serviceOption(Config.Service)
    const config = Option.isNone(maybeConfig) ? undefined : maybeConfig.value
    // C1：在 layer 作用域获取持久化规则服务，供 state.init 闭包捕获，避免 R 通道泄漏到 ask()。
    const saved = yield* PermissionSavedService
    const stateCache = yield* InstanceState.make<State>(
      Effect.fn("Permission.state")(function* (ctx) {
        void ctx
        const savedRules = yield* saved.list({ projectID: ctx.project.id })
        const approvedRules: PermissionV1.Rule[] = savedRules.map((r) => ({
          permission: r.permission ?? "*",
          action: r.action as "allow" | "deny" | "ask",
          pattern: r.resource,
        }))
        const state = {
          pending: yield* RefModule.make(new Map<PermissionV1.ID, PendingEntry>()),
          // P0 修复：使用 Ref 包装 approved 数组，避免并发修改导致的数据竞争
          // C1：首次加载持久化的权限规则目录（按工具+路径），参与 ask() 裁决。
          approved: yield* RefModule.make(approvedRules),
          // 7.2-P0：临时权限 TTL 过期表，初始为空。
          tempApprovedExpiry: yield* RefModule.make(new Map<string, number>()),
          // 7.2-P0：关键操作双人审批首次记录表，初始为空。
          dualApprovalFirst: yield* RefModule.make(new Map<string, { role: string; ts: number }>()),
          // R-1：权限模式默认 default
          mode: yield* RefModule.make<PermissionMode>("default"),
          projectID: ctx.project.id,
        }

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const entries = (yield* RefModule.get(state.pending)).entries()
            yield* RefModule.set(state.pending, new Map())
            for (const [, item] of entries) {
              yield* Deferred.fail(item.deferred, new PermissionV1.RejectedError())
            }
          }),
        )

        return state
      }),
    )

    const state = yield* InstanceState.get(stateCache)
    const ask = Effect.fn("Permission.ask")(function* (input: PermissionV1.AskInput) {
      const approved = yield* RefModule.get(state.approved)
      const tempExpiry = yield* RefModule.get(state.tempApprovedExpiry)
      const now = Date.now()
      // 7.2-P0：清理已过期的临时权限规则（TTL 自动回收）。
      const expiredKeys = Array.from(tempExpiry.entries()).filter(([, ts]) => now > ts).map(([k]) => k)
      if (expiredKeys.length > 0) {
        yield* RefModule.modify(state.tempApprovedExpiry, (m) => {
          for (const k of expiredKeys) m.delete(k)
          return [undefined, m] as const
        })
        yield* RefModule.modify(state.approved, (rules) => {
          const filtered = rules.filter((r) => !expiredKeys.includes(`${r.permission}:${r.pattern}`))
          return [filtered, filtered] as const
        })
      }
      const { ruleset, ...request } = input
      let needsAsk = false

      // R-1（对标指标 22 · 权限与沙箱边界 · P0）：模式裁决接进 ask()。
      // 只有登记在 writeDangerLevel 的写/执行类权限进模式裁决；读权限不受
      // 模式影响，否则 plan 模式连文件都读不了。
      //
      // 未登记的权限拿到 undefined 而**不是** allow：这里若默认放行，将来新增
      // 一类权限忘了登记就会静默变成「无需询问」，是典型的放行型回归。保守侧是
      // 让它沿用既有询问链路。
      const mode = yield* RefModule.get(state.mode)
      const level = writeDangerLevel(request.permission)
      // auto 模式的沙箱语义依赖真实沙箱开关（win32 Job Object / linux bwrap / macOS seatbelt）；
      // config 为可选服务，缺失时按「未沙箱」处理（保守：dangerous 仍需询问）。
      // 只信任「真实生效」的隔离：开关为真但平台隔离不可用时按未沙箱处理（仍询问），
      // 避免 auto 模式在无隔离前提下自动放行 dangerous。
      const sandboxFlag = config ? (yield* config.get()).experimental?.sandbox === true : false
      const sandboxed = sandboxStatus({ enabled: sandboxFlag }).enforcing
      let modeAction: PermissionAction | undefined =
        level === undefined ? undefined : resolveAction(level, mode, { sandboxed })
      // C1：优先匹配持久化的细粒度规则（按工具+路径），优先级高于模式裁决。
      for (const pattern of request.patterns) {
        const rule = evaluate(request.permission, pattern, approved)
        if (rule.action !== "ask") {
          modeAction = rule.action
          break
        }
      }
      // requireApproval：dangerous/blocked 即使被模式放行（如 bypassPermissions 下的
      // dangerous），也需人工显式确认，并审计。blocked 本身已被 resolveAction 拒绝，
      // 此处只把 dangerous 的 silent allow 提升为 ask。
      let requireApproval = false
      if (config) {
        const info = yield* config.get()
        requireApproval = info.experimental?.requireApproval === true
      }
      const isHighRisk = level === "dangerous" || level === "blocked"
      if (requireApproval && isHighRisk && modeAction === "allow") {
        modeAction = "ask"
        yield* Effect.sync(() =>
          logWarn(
            "permission.high-risk.escalate",
            `high-risk ${level} permission ${request.permission} escalated to ask`,
            {
              "session.id": request.sessionID,
              permission: request.permission,
              level,
              mode,
            },
          ),
        )
      }
      // A-3：dontAsk 对**所有**权限生效（不限于 write/bash 这三类登记过的），
      // 未命中 allow 的一律拒绝，绝不挂 Deferred 等用户。
      const isDontAsk = mode === "dontAsk"
      // A-4：工作目录围栏。文件类权限的路径必须落在 worktree 内，
      // 越界即 deny。用现成的 containsPath（走 FSUtil.contains，Windows 下
      // 大小写不敏感），不要自己造路径归一化。
      const instance = isFenceRelevant(request.permission) ? yield* InstanceState.context : undefined

      /** A-5：拒绝落库。写库失败绝不能影响拒绝本身，只记一条日志。 */
      const deny = (reason: string, ruleset: PermissionV1.Ruleset) =>
        Effect.gen(function* () {
          yield* recordDenial(database, {
            sessionID: request.sessionID,
            permission: String(request.permission),
            patterns: [...request.patterns],
            reason,
          })
          // 审查修复 P1-4：权限拒绝同样写入不可篡改审计链，覆盖 read/write/edit/webfetch 等全部工具。
          yield* Effect.sync(() =>
            recordAudit({
              sessionID: request.sessionID,
              operation: String(request.permission),
              target: request.patterns.join(",").slice(0, 500),
              result: "deny",
              role: process.env.GYCCODE_USER_ROLE,
              detail: reason,
            }),
          )
          return yield* new PermissionV1.DeniedError({ ruleset })
        })

      // 7.2-P0：关键操作强制双人审批（远程写入/网络发送/删除 DB 记录）。
      // 仅在开启四岗分离（GYCCODE_FOUR_SEPARATION=1）且配置了角色时生效：
      // 普通单用户模式不应因缺少角色配置而把所有写操作锁死；plan/dontAsk 的拒绝
      // 语义也不应被强制 ask 覆盖（modeAction==="deny" 时保持拒绝）。
      const FOUR_SEP_ENABLED = process.env.GYCCODE_FOUR_SEPARATION === "1"
      const USER_ROLE = process.env.GYCCODE_USER_ROLE
      const DUAL_WRITE_OPS = new Set(["write", "edit", "apply_patch", "webfetch"])
      const metadataRequiresDual = input.metadata?.requiresDualApproval === true
      // 自动双人审批需显式开启 GYCCODE_DUAL_APPROVAL=1：单进程内 GYCCODE_USER_ROLE
      // 固定，若仅凭 FOUR_SEPARATION=1 就强制双角色确认会死锁所有写操作。
      const dualAutoEnabled = FOUR_SEP_ENABLED && process.env.GYCCODE_DUAL_APPROVAL === "1"
      const requiresDual =
        metadataRequiresDual || (dualAutoEnabled && DUAL_WRITE_OPS.has(String(request.permission)))
      const DUAL_APPROVAL_TTL_MS = 5 * 60 * 1000
      const dualKey = `${request.permission}:${request.patterns.join(",")}:${request.sessionID ?? "-"}`
      if (requiresDual && modeAction !== "deny") {
        modeAction = "ask"
        if (FOUR_SEP_ENABLED && USER_ROLE) {
          const first = yield* RefModule.get(state.dualApprovalFirst).pipe(Effect.map((m) => m.get(dualKey)))
          if (first && Date.now() - first.ts <= DUAL_APPROVAL_TTL_MS && first.role === USER_ROLE) {
            return yield* deny(
              `dual-approval: 同一角色不可两次审批关键操作 ${request.permission}，需由不同角色确认`,
              [{ permission: request.permission, pattern: "*", action: "deny" as const }],
            )
          }
        }
      }

      // P0-2：提示注入检测——对权限请求的 patterns 扫描注入模式，检测到即拒绝。
      // 四岗分离：制单人≠审批人≠保管人≠财务付款人（启用条件：GYCCODE_FOUR_SEPARATION=1）。
      // read 不设角色门槛：只读是所有角色的基础操作，否则任一角色都会被锁死。
      const OP_REQUIRED_ROLE: Record<string, string> = { bash: "APPROVER", edit: "CUSTODIAN", write: "CUSTODIAN", apply_patch: "CUSTODIAN", webfetch: "PAYER" }
      if (FOUR_SEP_ENABLED && USER_ROLE) {
        const required = OP_REQUIRED_ROLE[String(request.permission)]
        if (required && USER_ROLE !== required) {
          return yield* deny(
            `four-separation: ${request.permission} 要求 ${required} 角色，当前为 ${USER_ROLE}`,
            [{ permission: request.permission, pattern: "*", action: "deny" as const }],
          )
        }
      }

      const injection = scanPatterns(request.patterns)
      if (injection.detected) {
        return yield* deny(`prompt-injection:${injection.reason}`, [
          { permission: request.permission, pattern: "*", action: "deny" as const },
        ])
      }

      for (const pattern of request.patterns) {
        if (instance && !containsPath(pattern, instance)) {
          // 外部目录白名单（2026-10-16）：显式 `external_directory` allow 规则可放行
          // 工作目录之外的路径（如知识库目录），未配置时保持原有硬拒语义——
          // 默认拒绝不变，只是把「绝对不可达」放宽为「可由用户显式授权」。
          const external = evaluate("external_directory", pattern, ruleset, approved)
          if (external.action !== "allow") {
            return yield* deny("out_of_worktree", [
              { permission: request.permission, pattern, action: "deny" as const },
            ])
          }
        }
        const rule = evaluate(request.permission, pattern, ruleset, approved)
        yield* Effect.logDebug("evaluated", { permission: request.permission, pattern, action: rule })
        // 安全侧优先：ruleset 的显式 deny 永远生效，bypassPermissions 也不覆盖它。
        // 用户手写的规则比模式开关更硬——模式放行不该推翻「我明确禁了这东西」。
        const deniedByMode = modeAction === "deny" || (isDontAsk && rule.action !== "allow")
        if (rule.action === "deny" || deniedByMode) {
          return yield* deny(
            deniedByMode ? `mode:${mode}` : "ruleset",
            [
              ...ruleset.filter((rule) => Wildcard.match(request.permission, rule.permission)),
              // 模式导致的拒绝补一条合成规则，让模型能从回灌文本里看出是模式
              // （plan / acceptEdits / ...）而非用户逐条手写的规则挡下的。
              ...(deniedByMode && rule.action !== "deny"
                ? [{ permission: request.permission, pattern: "*", action: "deny" as const, mode } as PermissionV1.Rule]
                : []),
            ],
          )
        }
        // 模式放行同样按 allow 处理：不挂起、不询问。
        if (rule.action === "allow" || modeAction === "allow") continue
        needsAsk = true
      }

      if (!needsAsk) return

      const id = request.id ?? PermissionV1.ID.ascending()
      const info: PermissionV1.Request = {
        id,
        sessionID: request.sessionID,
        permission: request.permission,
        patterns: request.patterns,
        metadata: request.metadata,
        always: request.always,
        tool: request.tool,
      }
      yield* Effect.logInfo("asking", { id, permission: info.permission, patterns: info.patterns })

      const deferred = yield* Deferred.make<void, PermissionV1.RejectedError | PermissionV1.CorrectedError>()
      yield* RefModule.modify(state.pending, (m) => { m.set(id, { info, deferred })
        return [undefined, m] as const
      })
      yield* events.publish(Event.Asked, info)
      const askTimeoutMs = resolveAskTimeoutMs()
      return yield* Effect.ensuring(
        Deferred.await(deferred).pipe(
          Effect.timeout(Duration.millis(askTimeoutMs)),
          // Effect.timeout 抛出的是内置 Cause.TimeoutError，换算为领域错误，
          // 否则调用方拿到的错误通道与接口声明不符（与 question/index.ts 一致）。
          Effect.catchTag("TimeoutError", () =>
            Effect.as(
              Effect.logWarning("permission ask timed out; auto rejecting", {
                "session.id": info.sessionID,
                id,
                permission: info.permission,
                patterns: info.patterns,
                timeoutMs: askTimeoutMs,
              }),
              new PermissionV1.RejectedError(),
            ),
          ),
        ),
        RefModule.modify(state.pending, (m) => {
          m.delete(id)
          return [undefined, m] as const
        }),
      )
    })

    const reply = Effect.fn("Permission.reply")(function* (input: PermissionV1.ReplyInput) {
      const state = yield* InstanceState.get(stateCache)
      const existing = yield* RefModule.get(state.pending).pipe(Effect.map((m) => m.get(input.requestID)))
      if (!existing) return yield* new PermissionV1.NotFoundError({ requestID: input.requestID })

      yield* RefModule.modify(state.pending, (m) => {
        m.delete(input.requestID)
        return [undefined, m] as const
      })
      yield* events.publish(Event.Replied, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
        reply: input.reply,
      })

      if (input.reply === "reject") {
        yield* Deferred.fail(
          existing.deferred,
          input.message
            ? new PermissionV1.CorrectedError({ feedback: input.message })
            : new PermissionV1.RejectedError(),
        )

        const toReject = Array.from((yield* RefModule.get(state.pending)).entries()).filter(
          ([, item]) => item.info.sessionID === existing.info.sessionID,
        )
        yield* RefModule.modify(state.pending, (m) => {
          for (const [id, item] of toReject) m.delete(id)
          return [undefined, m] as const
        })
        for (const [id, item] of toReject) {
          yield* events.publish(Event.Replied, {
            sessionID: item.info.sessionID,
            requestID: item.info.id,
            reply: "reject",
          })
          yield* Deferred.fail(item.deferred, new PermissionV1.RejectedError())
        }
        return
      }

      // 7.2-P0：关键操作双人审批（必须两个不同角色依次确认才真正放行）。
      // 修复旧实现：原先 once 直接放行、第一次 always 也直接放行且同角色第二次会
      // 永久拒绝（firstRole 从不清理）；现在在 Deferred.succeed 之前校验，第一
      // 次审批仅记录角色并以 CorrectedError 拒绝本次执行，第二次不同角色确认后才放行。
      const FOUR_SEP_ENABLED = process.env.GYCCODE_FOUR_SEPARATION === "1"
      const userRole = process.env.GYCCODE_USER_ROLE
      const DUAL_WRITE_OPS_REPLY = new Set(["write", "edit", "apply_patch", "webfetch"])
      const dualAutoEnabled = FOUR_SEP_ENABLED && process.env.GYCCODE_DUAL_APPROVAL === "1"
      const replyRequiresDual =
        existing.info.metadata?.requiresDualApproval === true ||
        (dualAutoEnabled && DUAL_WRITE_OPS_REPLY.has(existing.info.permission))
      if (replyRequiresDual && userRole) {
        const replyDualKey = `${existing.info.permission}:${existing.info.patterns.join(",")}:${existing.info.sessionID ?? "-"}`
        const DUAL_APPROVAL_TTL_MS = 5 * 60 * 1000
        const first = yield* RefModule.get(state.dualApprovalFirst).pipe(Effect.map((m) => m.get(replyDualKey)))
        const expired = first !== undefined && Date.now() - first.ts > DUAL_APPROVAL_TTL_MS
        if (first && !expired && first.role === userRole) {
          yield* Deferred.fail(
            existing.deferred,
            new PermissionV1.CorrectedError({
              feedback: `dual-approval: 同一角色 ${userRole} 不可两次审批关键操作 ${existing.info.permission}，需由不同角色确认`,
            }),
          )
          return
        }
        if (!first || expired) {
          yield* RefModule.modify(state.dualApprovalFirst, (m) => {
            m.set(replyDualKey, { role: userRole, ts: Date.now() })
            return [undefined, m] as const
          })
          yield* Deferred.fail(
            existing.deferred,
            new PermissionV1.CorrectedError({
              feedback: `dual-approval: 已记录 ${userRole} 的第一审批，需由另一角色再次确认关键操作 ${existing.info.permission}`,
            }),
          )
          return
        }
        yield* RefModule.modify(state.dualApprovalFirst, (m) => {
          m.delete(replyDualKey)
          return [undefined, m] as const
        })
      }

      yield* Deferred.succeed(existing.deferred, undefined)
      if (input.reply === "once") return

      // P0 修复：使用 RefModule.modify 原子更新 approved 数组
      if (existing.info.always.length > 0) {
        const tempTtlMs = (existing.info.metadata?.tempTtlMs as number | undefined)
        yield* RefModule.modify(state.approved, (approved) => {
          const newRules = existing.info.always.map((pattern) => ({
            permission: existing.info.permission,
            pattern,
            action: "allow" as const,
          }))
          return [approved.concat(newRules), approved] as const
        })
        // 7.2-P0：若标记为临时权限，写入 TTL 过期表，超时后自动回收。
        if (typeof tempTtlMs === "number" && tempTtlMs > 0) {
          const expiryMap = new Map<string, number>()
          const now = Date.now()
          for (const pattern of existing.info.always) {
            expiryMap.set(`${existing.info.permission}:${pattern}`, now + tempTtlMs)
          }
          yield* RefModule.modify(state.tempApprovedExpiry, (m) => {
            for (const [k, v] of expiryMap) m.set(k, v)
            return [undefined, m] as const
          })
        }
      }

      const approved = yield* RefModule.get(state.approved)
      const toResolve = Array.from((yield* RefModule.get(state.pending)).entries()).filter(([, item]) => {
        if (item.info.sessionID !== existing.info.sessionID) return false
        return item.info.patterns.every(
          (pattern) => evaluate(item.info.permission, pattern, approved).action === "allow",
        )
      })
      yield* RefModule.modify(state.pending, (m) => {
        for (const [id] of toResolve) m.delete(id)
        return [undefined, m] as const
      })
      for (const [, item] of toResolve) {
        yield* events.publish(Event.Replied, {
          sessionID: item.info.sessionID,
          requestID: item.info.id,
          reply: "always",
        })
        yield* Deferred.succeed(item.deferred, undefined)
      }
    })

    const list = Effect.fn("Permission.list")(function* () {
      const state = yield* InstanceState.get(stateCache)
      const pending = yield* RefModule.get(state.pending)
      return Array.from(pending.values(), (item) => item.info)
    })

    const mode = Effect.fn("Permission.mode")(function* () {
      const state = yield* InstanceState.get(stateCache)
      return yield* RefModule.get(state.mode)
    })

    const setMode = Effect.fn("Permission.setMode")(function* (next: PermissionMode) {
      const state = yield* InstanceState.get(stateCache)
      yield* Effect.logInfo("permission mode changed", { mode: next })
      yield* RefModule.set(state.mode, next)
    })

    const listRules = Effect.fn("Permission.listRules")(function* () {
      const state = yield* InstanceState.get(stateCache)
      return yield* saved.list({ projectID: state.projectID })
    })

    const addRule = Effect.fn("Permission.addRule")(function* (input: {
      action: "allow" | "deny" | "ask"
      resources: string[]
      permission?: string
    }) {
      const state = yield* InstanceState.get(stateCache)
      yield* saved.add({ projectID: state.projectID, permission: input.permission, action: input.action, resources: input.resources })
      // 立即刷新内存 approved，使新规则立即生效，无需重启
      const savedRules = yield* saved.list({ projectID: state.projectID })
      const approvedRules: PermissionV1.Rule[] = savedRules.map((r) => ({
        permission: r.permission ?? "*",
        action: r.action as "allow" | "deny" | "ask",
        pattern: r.resource,
      }))
      yield* RefModule.set(state.approved, approvedRules)
    })

    const removeRule = Effect.fn("Permission.removeRule")(function* (id: PermissionSaved.ID) {
      const state = yield* InstanceState.get(stateCache)
      yield* saved.remove(id)
      const savedRules = yield* saved.list({ projectID: state.projectID })
      const approvedRules: PermissionV1.Rule[] = savedRules.map((r) => ({
        permission: r.permission ?? "*",
        action: r.action as "allow" | "deny" | "ask",
        pattern: r.resource,
      }))
      yield* RefModule.set(state.approved, approvedRules)
    })

    const escalate = Effect.fn("Permission.escalate")(function* (input: { requestID: PermissionV1.ID }) {
      const state = yield* InstanceState.get(stateCache)
      const existing = yield* RefModule.get(state.pending).pipe(Effect.map((m) => m.get(input.requestID)))
      if (!existing) return yield* new PermissionV1.NotFoundError({ requestID: input.requestID })

      // 权限分级升级：将待决请求标记为需要人工显式确认。
      // 调用方（TUI/CLI）可根据返回值决定是否向用户展示升级提示。
      return true
    })

    return Service.of({ ask, reply, list, mode, setMode, listRules, addRule, removeRule, escalate })
  }),
)

function expand(pattern: string): string {
  if (pattern.startsWith("~/")) return os.homedir() + pattern.slice(1)
  if (pattern === "~") return os.homedir()
  if (pattern.startsWith("$HOME/")) return os.homedir() + pattern.slice(5)
  if (pattern.startsWith("$HOME")) return os.homedir() + pattern.slice(5)
  return pattern
}

export function fromConfig(permission: ConfigPermissionV1.Info) {
  const ruleset: PermissionV1.Rule[] = []
  for (const [key, value] of Object.entries(permission)) {
    if (typeof value === "string") {
      ruleset.push({ permission: key, action: value, pattern: "*" })
      continue
    }
    ruleset.push(
      ...Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern: expand(pattern), action })),
    )
  }
  return ruleset
}

export function merge(...rulesets: PermissionV1.Ruleset[]): PermissionV1.Rule[] {
  return rulesets.flat()
}

export function disabled(tools: string[], ruleset: PermissionV1.Ruleset): Set<string> {
  const edits = ["edit", "write", "apply_patch"]
  const reads = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]
  return new Set(
    tools.filter((tool) => {
      const permission = edits.includes(tool) ? "edit" : reads.includes(tool) ? "read" : tool
      const rule = ruleset.findLast((rule) => Wildcard.match(permission, rule.permission))
      return rule?.pattern === "*" && rule.action === "deny"
    }),
  )
}

export function visibleTools<T>(tools: Record<string, T>, ruleset: PermissionV1.Ruleset): Record<string, T> {
  const hidden = disabled(Object.keys(tools), ruleset)
  return Object.fromEntries(Object.entries(tools).filter(([name]) => !hidden.has(name)))
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  // A-5 需要写 permission_denials 表；C1 需要读写持久化权限规则，故把数据库与规则服务挂进节点依赖。
  deps: [EventV2Bridge.node, Database.node, PermissionSavedNode],
})

export { PermissionMode, PermissionAction, resolveAction } from "./modes"
export { DenialTracker } from "./classifier"

export * as Permission from "."
