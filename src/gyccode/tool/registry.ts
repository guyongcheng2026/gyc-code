import { LayerNode } from "@gyccode/core/effect/layer-node"
import { httpClient } from "@gyccode/core/effect/app-node-platform"
import { Ripgrep } from "@gyccode/core/ripgrep"
import { PlanExitTool, PlanEnterTool } from "./plan"
import { EnterWorktreeTool, ExitWorktreeTool, ListWorktreeTool } from "./worktree"
import {
  GitStatusTool,
  GitDiffTool,
  GitLogTool,
  GitCommitTool,
  GitBranchTool,
  GitStashTool,
  GitPushTool,
  GhPrCreateTool,
  CiStatusTool,
  FileRollbackTool,
} from "./git"
import { NotebookEditTool } from "./notebook"
import { ScheduleCronTool, CronDeleteTool, CronListTool, CronScheduler } from "./cron"
import { McpAuthTool } from "./mcp-auth"
import { Session } from "@/session/session"
import { QuestionTool } from "./question"
import { ShellTool } from "./shell"
import { BashBackgroundTool } from "./bash-background"
import { DescribeImageTool } from "./describe-image"
import { EditTool } from "./edit"
import { GlobTool } from "./glob"
import { GrepTool } from "./grep"
import { ReadTool } from "./read"
import { MemoryReadTool, MemorySearchTool } from "./memory"
import { TaskTool } from "./task"
import { TaskManage } from "./task-manage"
import { SwarmTool } from "./swarm"
import { ActorTool } from "./actor"
import { Database } from "@gyccode/core/database/database"
import { TodoWriteTool } from "./todo"
import { WebFetchTool } from "./webfetch"
import { BrowserTool } from "./browser-screenshot"
import { WriteTool } from "./write"
import { InvalidTool } from "./invalid"
import { SkillTool } from "./skill"
import { BriefTool } from "./brief"
import { SleepTool } from "./sleep"
import { PeerSendTool, PeerReadTool } from "./peer"
import { ToolSearchTool, type SearchToolSource } from "./toolsearch"
import { ConfigTool } from "./config"
import * as Tool from "./tool"
import { Config } from "@/config/config"
import { type ToolContext as PluginToolContext, type ToolDefinition } from "@gyccode/protocol/plugin"
import type { JSONSchema7, JSONSchema7Definition } from "@ai-sdk/provider"
import { Schema } from "effect"
import z from "zod"
import { Plugin } from "../plugin"
import { Provider } from "@/provider/provider"

import { WebSearchTool } from "./websearch"
import { LspTool } from "./lsp"
import { FindReferencesTool } from "./find-references"
import * as Truncate from "./truncate"
import { ApplyPatchTool } from "./apply_patch"
import { Glob } from "@gyccode/core/util/glob"
import path from "path"
import { pathToFileURL } from "url"
import { Effect, Layer, Context } from "effect"
import { CrossSpawnSpawner } from "@gyccode/core/cross-spawn-spawner"
import { AppProcess } from "@gyccode/core/process"
import { Format } from "../format"
import { InstanceState } from "@/effect/instance-state"
import { EffectBridge } from "@/effect/bridge"
import { Question } from "../question"
import { Todo } from "../session/todo"
import { LSP } from "@/lsp/lsp"
import { Instruction } from "../session/instruction"
import { FSUtil } from "@gyccode/core/fs-util"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Agent } from "../agent/agent"
import { Skill } from "../skill"
import { Permission } from "@/permission"
import { BackgroundJob } from "@/background/job"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@gyccode/core/provider"
import { ModelV2 } from "@gyccode/core/model"
import { MCP } from "@/mcp"
import { PermissionV1 } from "@gyccode/core/v1/permission"
import { McpCatalog } from "@/mcp/catalog"
import { Worktree } from "@/worktree"
import { Git } from "@/git"

export function webSearchEnabled(providerID: ProviderV2.ID, flags = { exa: false, parallel: false }) {
  return providerID === ProviderV2.ID.gyccode || flags.exa || flags.parallel
}

type TaskDef = Tool.InferDef<typeof TaskTool>
type ReadDef = Tool.InferDef<typeof ReadTool>
type SwarmDef = Tool.InferDef<typeof SwarmTool>

type State = {
  custom: Tool.Def[]
  builtin: Tool.Def[]
  task: TaskDef
  read: ReadDef
  swarm: SwarmDef
}

export interface Interface {
  readonly ids: () => Effect.Effect<string[]>
  readonly all: () => Effect.Effect<Tool.Def[]>
  readonly named: () => Effect.Effect<{ task: TaskDef; read: ReadDef }>
  readonly tools: (model: {
    providerID: ProviderV2.ID
    modelID: ModelV2.ID
    agent: Agent.Info
    permission?: PermissionV1.Ruleset
  }) => Effect.Effect<Tool.Def[]>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/ToolRegistry") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const plugin = yield* Plugin.Service
    const agents = yield* Agent.Service
    const truncate = yield* Truncate.Service
    const flags = yield* RuntimeFlags.Service
    const mcp = yield* MCP.Service

    const invalid = yield* InvalidTool
    const task = yield* TaskTool
    const bg = yield* BackgroundJob.Service
    const taskManageService = TaskManage.liveService(bg)
    const taskList = TaskManage.list(taskManageService)
    const taskGet = TaskManage.get(taskManageService)
    const taskStop = TaskManage.stop(taskManageService)
    const swarm = yield* SwarmTool
    const actor = yield* ActorTool
    const read = yield* ReadTool
    const question = yield* QuestionTool
    const todo = yield* TodoWriteTool
    const lsptool = yield* LspTool
    const findReferences = yield* FindReferencesTool
    const plan = yield* PlanExitTool
    const planEnter = yield* PlanEnterTool
    const worktreeEnter = yield* EnterWorktreeTool
    const worktreeExit = yield* ExitWorktreeTool
    const worktreeList = yield* ListWorktreeTool
    // P0-3（对标指标 8）：模型此前只能靠 shell 敲 git 命令，底层 Git.Service
    // 完备却不暴露。注册为独立工具后无需拼命令、无需处理引号转义。
    const gitStatus = yield* GitStatusTool
    const gitDiff = yield* GitDiffTool
    const gitLog = yield* GitLogTool
    const gitCommit = yield* GitCommitTool
    const gitBranch = yield* GitBranchTool
    const gitStash = yield* GitStashTool
    // W-3 / W-4 / W-5：推送、建 PR、查 CI、单文件回滚
    const gitPush = yield* GitPushTool
    const ghPrCreate = yield* GhPrCreateTool
    const ciStatus = yield* CiStatusTool
    const fileRollback = yield* FileRollbackTool
    const notebook = yield* NotebookEditTool
    const scheduleCron = yield* ScheduleCronTool
    const cronDelete = yield* CronDeleteTool
    const cronList = yield* CronListTool
    const mcpAuth = yield* McpAuthTool
    const webfetch = yield* WebFetchTool
    const browser = yield* BrowserTool
    const websearch = yield* WebSearchTool
    const shell = yield* ShellTool
    // P0-4：bash 的 background 只负责启动，查询与终止由这个配套工具闭环。
    const bashBackground = yield* BashBackgroundTool
    const describeImage = yield* DescribeImageTool
    const globtool = yield* GlobTool
    const writetool = yield* WriteTool
    const edit = yield* EditTool
    const greptool = yield* GrepTool
    const patchtool = yield* ApplyPatchTool
    const skilltool = yield* SkillTool
    const brieftool = yield* BriefTool
    const peersend = yield* PeerSendTool
    const peerread = yield* PeerReadTool
    // P0-2：让 agent 主动检索跨会话记忆（只读），而非只依赖系统提示的被动注入。
    const memorySearch = yield* MemorySearchTool
    const memoryRead = yield* MemoryReadTool
    const agent = yield* Agent.Service
    const codeMode = flags.experimentalCodeMode
      ? yield* Effect.promise(() => import("./code-mode")).pipe(
          Effect.catch(() => {
            Effect.logWarning("experimental code mode failed to load, disabling")
            return Effect.succeed(undefined)
          }),
        )
      : undefined
    const codeModeTool = codeMode ? yield* codeMode.CodeModeTool : undefined

    // 独立工具（无 state 依赖）：sleep 等待、config 读写配置。
    const sleep = yield* SleepTool
    const configtool = yield* ConfigTool
    // 工具搜索：搜索源在 state 构建时由 fn 内赋值（避免循环依赖与额外的环境需求）。
    let toolSearchSources: (() => Effect.Effect<readonly SearchToolSource[]>) | undefined
    const toolsearch = yield* ToolSearchTool(() => (toolSearchSources ? toolSearchSources() : Effect.succeed([])))

    const state = yield* InstanceState.make<State>(
      Effect.fn("ToolRegistry.state")(function* (ctx) {
        const custom: Tool.Def[] = []

        function fromPlugin(id: string, def: ToolDefinition): Tool.Def {
          // Plugin tools still expose Zod args publicly; keep that compatibility
          // boxed at the registry boundary and give the LLM the original JSON Schema.
          // Normalize missing args to `{}` once — pre-1.14.49 the code was
          // `z.object(def.args)` and Zod silently tolerated undefined (#27451, #27630).
          const args = def.args ?? {}
          const entries = Object.entries(args)
          const allZod = entries.every((entry) => isZodType(entry[1]))
          const zodParams = allZod ? z.object(args) : undefined
          const jsonSchema = zodParams ? zodJsonSchema(zodParams) : legacyJsonSchema(entries)
          const parameters = zodParams
            ? Schema.declare<unknown>((u): u is unknown => zodParams.safeParse(u).success)
            : Schema.Unknown
          return {
            id,
            parameters,
            jsonSchema,
            description: def.description,
            execute: (args, toolCtx) =>
              Effect.gen(function* () {
                // Bridge the host's Effect-based `ask` into a Promise-returning
                // function for the plugin to make sure context persists
                const bridge = yield* EffectBridge.make()
                const pluginCtx: PluginToolContext = {
                  ...toolCtx,
                  ask: (req) => bridge.promise(toolCtx.ask(req)),
                  directory: ctx.directory,
                  worktree: ctx.worktree,
                }
                const result = yield* Effect.promise(() =>
                  def.execute(args as unknown as Parameters<typeof def.execute>[0], pluginCtx),
                )
                // P1 修复：验证 result 类型，避免访问 undefined 属性
                const isResultObject = (r: unknown): r is { output?: unknown; metadata?: unknown; attachments?: unknown; title?: string } =>
                  r !== null && typeof r === "object"
                const isRecord = (r: unknown): r is Record<string, unknown> => r !== null && typeof r === "object" && !Array.isArray(r)
                const output: string = typeof result === "string" ? result : (isResultObject(result) ? String(result.output ?? "") : "")
                const metadata = typeof result === "string" ? {} : (isResultObject(result) && isRecord(result.metadata) ? result.metadata : {})
                const attachments = typeof result === "string" ? undefined : (isResultObject(result) && Array.isArray(result.attachments) ? result.attachments : undefined)
                const info = yield* agent.get(toolCtx.agent)
                const out = yield* truncate.output(output, {}, info)
                return {
                  title: typeof result === "string" ? "" : (result.title ?? ""),
                  output: out.truncated ? out.content : output,
                  attachments,
                  metadata: {
                    ...metadata,
                    truncated: out.truncated,
                    ...(out.truncated && { outputPath: out.outputPath }),
                  },
                }
              }).pipe(
                Effect.withSpan("Tool.execute", {
                  attributes: {
                    "tool.name": id,
                    "session.id": toolCtx.sessionID,
                    "message.id": toolCtx.messageID,
                    ...(toolCtx.callID ? { "tool.call_id": toolCtx.callID } : {}),
                  },
                }),
              ),
          }
        }

        const dirs = yield* config.directories()
        const matches = dirs.flatMap((dir) =>
          Glob.scanSync("{tool,tools}/*.{js,ts}", { cwd: dir, absolute: true, dot: true, symlink: true }),
        )
        if (matches.length) yield* config.waitForDependencies()
        for (const match of matches) {
          const namespace = path.basename(match, path.extname(match))
          // `match` is an absolute filesystem path from `Glob.scanSync(..., { absolute: true })`.
          // Import it as `file://` so Node on Windows accepts the dynamic import.
          const mod = yield* Effect.promise(() => import(pathToFileURL(match).href))
          for (const [id, def] of Object.entries(mod)) {
            if (!isPluginTool(def)) continue
            custom.push(fromPlugin(id === "default" ? namespace : `${namespace}_${id}`, def))
          }
        }

        const plugins = yield* plugin.list()
        for (const p of plugins) {
          for (const [id, def] of Object.entries(p.tool ?? {})) {
            custom.push(fromPlugin(id, def))
          }
        }

        yield* config.get()
        const questionEnabled = ["app", "cli", "desktop"].includes(flags.client) || flags.enableQuestionTool
        // P0-3：git 工具只对 Git 项目暴露。非 Git 项目上暴露它们，模型只会
        // 反复调用注定失败的工具，白白消耗轮次。
        const gitProject = ctx.project.vcs === "git"

        const tool = yield* Effect.all({
          invalid: Tool.init(invalid),
          shell: Tool.init(shell),
          bashBackground: Tool.init(bashBackground),
  describeImage: Tool.init(describeImage),
          read: Tool.init(read),
          glob: Tool.init(globtool),
          grep: Tool.init(greptool),
          edit: Tool.init(edit),
          write: Tool.init(writetool),
          task: Tool.init(task),
          swarm: Tool.init(swarm),
          actor: Tool.init(actor),
          taskList: Tool.init(taskList),
          taskGet: Tool.init(taskGet),
          taskStop: Tool.init(taskStop),
          fetch: Tool.init(webfetch),
          browser: Tool.init(browser),
          todo: Tool.init(todo),
          search: Tool.init(websearch),
          skill: Tool.init(skilltool),
          patch: Tool.init(patchtool),
          question: Tool.init(question),
          lsp: Tool.init(lsptool),
          findReferences: Tool.init(findReferences),
          plan: Tool.init(plan),
          planEnter: Tool.init(planEnter),
          worktreeEnter: Tool.init(worktreeEnter),
          worktreeExit: Tool.init(worktreeExit),
          worktreeList: Tool.init(worktreeList),
          gitStatus: Tool.init(gitStatus),
          gitDiff: Tool.init(gitDiff),
          gitLog: Tool.init(gitLog),
          gitCommit: Tool.init(gitCommit),
          gitBranch: Tool.init(gitBranch),
          gitStash: Tool.init(gitStash),
          gitPush: Tool.init(gitPush),
          ghPrCreate: Tool.init(ghPrCreate),
          ciStatus: Tool.init(ciStatus),
          fileRollback: Tool.init(fileRollback),
          notebook: Tool.init(notebook),
          scheduleCron: Tool.init(scheduleCron),
          cronDelete: Tool.init(cronDelete),
          cronList: Tool.init(cronList),
          mcpAuth: Tool.init(mcpAuth),
          brief: Tool.init(brieftool),
          sleep: Tool.init(sleep),
          peerSend: Tool.init(peersend),
          peerRead: Tool.init(peerread),
          memorySearch: Tool.init(memorySearch),
          memoryRead: Tool.init(memoryRead),
          config: Tool.init(configtool),
          ...(codeModeTool ? { execute: Tool.init(codeModeTool) } : {}),
        })

        // 工具搜索（tool_search）：搜索源引用本 fn 内的工具快照（builtin + custom）。
        toolSearchSources = () =>
          Effect.succeed([
            ...Object.values(tool).map((item) => ({ id: item.id, description: item.description })),
            ...custom.map((item) => ({ id: item.id, description: item.description })),
          ])
        const toolSearchDef = yield* Tool.init(toolsearch)

        return {
          custom,
          builtin: [
            tool.invalid,
            ...(questionEnabled ? [tool.question] : []),
            tool.brief,
            tool.shell,
            tool.bashBackground,
    tool.describeImage,
            tool.read,
            tool.glob,
            tool.grep,
            tool.edit,
            tool.write,
            tool.task,
            tool.swarm,
            tool.actor,
            tool.taskList,
            tool.taskGet,
            tool.taskStop,
            tool.fetch,
            tool.browser,
            tool.todo,
            tool.search,
            tool.skill,
            tool.patch,
            tool.sleep,
            tool.config,
            toolSearchDef,
            ...(tool.execute ? [tool.execute] : []),
            ...(flags.experimentalLspTool ? [tool.lsp] : []),
            // find_references 自带 ripgrep 降级，不随 LSP 实验开关一起隐藏。
            // 它此前只 Tool.init 未进 builtin，表现为「搜得到、调不了」。
            tool.findReferences,
            ...(flags.experimentalPlanMode && flags.client === "cli" ? [tool.plan, tool.planEnter] : []),
            ...(flags.experimentalWorkspaces ? [tool.worktreeEnter, tool.worktreeExit, tool.worktreeList] : []),
            // P0-3：git 工具仅对 Git 项目暴露——非 Git 项目（vcs !== "git"）
            // 上暴露它们只会诱导模型去调用注定失败的工具。
            ...(gitProject
              ? [tool.gitStatus, tool.gitDiff, tool.gitLog, tool.gitCommit, tool.gitBranch, tool.gitStash, tool.gitPush, tool.ghPrCreate, tool.ciStatus]
              : []),
            // 写前备份的单文件回滚入口：同属「改错了怎么退」，但不依赖 git，
            // 非 Git 工程同样可用。此前同样只 Tool.init 未进 builtin。
            tool.fileRollback,
            tool.notebook,
            tool.scheduleCron,
            tool.cronDelete,
            tool.cronList,
            tool.mcpAuth,
            tool.peerSend,
            tool.peerRead,
            tool.memorySearch,
            tool.memoryRead,
          ],
          task: tool.task,
          read: tool.read,
          swarm: tool.swarm,
        }
      }),
    )

    const all: Interface["all"] = Effect.fn("ToolRegistry.all")(function* () {
      const s = yield* InstanceState.get(state)
      return [...s.builtin, ...s.custom] as Tool.Def[]
    })

    const ids: Interface["ids"] = Effect.fn("ToolRegistry.ids")(function* () {
      return (yield* all()).map((tool) => tool.id)
    })

    const describeTask = Effect.fn("ToolRegistry.describeTask")(function* (agent: Agent.Info) {
      const items = (yield* agents.list()).filter((item) => item.mode !== "primary")
      const filtered = items.filter(
        (item) => Permission.evaluate("task", item.name, agent.permission).action !== "deny",
      )
      const list = filtered.toSorted((a, b) => a.name.localeCompare(b.name))
      const description = list
        .map(
          (item) =>
            `- ${item.name}: ${item.description ?? "This subagent should only be called manually by the user."}`,
        )
        .join("\n")
      return ["Available agent types and the tools they have access to:", description].join("\n")
    })

    const describeCodeMode = Effect.fn("ToolRegistry.describeCodeMode")(function* (input: {
      agent: Agent.Info
      permission?: PermissionV1.Ruleset
    }) {
      if (!codeMode) return
      const ruleset = Permission.merge(input.agent.permission, input.permission ?? [])
      const tools = Permission.visibleTools(yield* mcp.tools(), ruleset)
      if (Object.keys(tools).length === 0) return
      return codeMode.describeCatalog(tools, Object.keys(yield* mcp.clients()).map(McpCatalog.sanitize))
    })

    const tools: Interface["tools"] = Effect.fn("ToolRegistry.tools")(function* (input) {
      const filtered = (yield* all()).filter((tool) => {
        if (tool.id === WebSearchTool.id) {
          return webSearchEnabled(input.providerID, { exa: flags.enableExa, parallel: flags.enableParallel })
        }

        const usePatch =
          input.modelID.includes("gpt-") && !input.modelID.includes("oss") && !input.modelID.includes("gpt-4")
        if (tool.id === ApplyPatchTool.id) return usePatch
        if (tool.id === EditTool.id || tool.id === WriteTool.id) return !usePatch

        return true
      })

      const codeModeDescription = filtered.some((tool) => tool.id === "execute")
        ? yield* describeCodeMode(input)
        : undefined
      const visible = filtered.filter((tool) => tool.id !== "execute" || codeModeDescription)

      return yield* Effect.forEach(
        visible,
        Effect.fnUntraced(function* (tool: Tool.Def) {
          const output = {
            description: tool.description,
            parameters: tool.parameters,
            jsonSchema: tool.jsonSchema,
          }
          yield* plugin.trigger("tool.definition", { toolID: tool.id }, output)
          const jsonSchema =
            output.parameters === tool.parameters || output.jsonSchema !== tool.jsonSchema
              ? output.jsonSchema
              : undefined
          return {
            id: tool.id,
            description: [
              output.description,
              tool.id === TaskTool.id ? yield* describeTask(input.agent) : undefined,
              tool.id === "execute" ? codeModeDescription : undefined,
            ]
              .filter(Boolean)
              .join("\n"),
            parameters: output.parameters,
            jsonSchema,
            execute: tool.execute,
            formatValidationError: tool.formatValidationError,
          }
        }),
        { concurrency: "unbounded" },
      )
    })

    const named: Interface["named"] = Effect.fn("ToolRegistry.named")(function* () {
      const s = yield* InstanceState.get(state)
      return { task: s.task, read: s.read }
    })

    return Service.of({ ids, all, named, tools })
  }),
)

function isZodType(value: unknown): value is z.ZodType {
  return typeof value === "object" && value !== null && "_zod" in value
}

function isPluginTool(value: unknown): value is ToolDefinition {
  return typeof value === "object" && value !== null && "args" in value && "description" in value && "execute" in value
}

function isJsonSchemaDefinition(value: unknown): value is JSONSchema7Definition {
  return typeof value === "boolean" || (typeof value === "object" && value !== null && !Array.isArray(value))
}

function legacyJsonSchema(entries: [string, unknown][]): JSONSchema7 {
  const properties = Object.fromEntries(
    entries.filter((entry): entry is [string, JSONSchema7Definition] => isJsonSchemaDefinition(entry[1])),
  )
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
  }
}

function zodJsonSchema(schema: z.ZodType): JSONSchema7 {
  const result = normalizeZodJsonSchema(z.toJSONSchema(schema, { io: "input", metadata: zodMetadataRegistry(schema) }))
  if (!isJsonSchemaObject(result)) throw new Error("plugin tool Zod schema produced a non-object JSON Schema")
  const { $defs, ...rest } = result
  return (
    $defs && isJsonSchemaObject($defs) ? { ...rest, definitions: $defs as JSONSchema7["definitions"] } : rest
  ) as JSONSchema7
}

function zodMetadataRegistry(schema: z.ZodType) {
  const registry = z.registry<Record<string, unknown>>()
  const seen = new WeakSet<object>()
  const collect = (value: unknown) => {
    if (typeof value !== "object" || value === null) return
    if (seen.has(value)) return
    seen.add(value)

    if (isZodType(value)) {
      const metadata = typeof value.meta === "function" ? value.meta() : undefined
      const description = typeof value.description === "string" ? value.description : undefined
      const merged = {
        ...(metadata && typeof metadata === "object" ? metadata : {}),
        ...(description ? { description } : {}),
      }
      if (Object.keys(merged).length) registry.add(value, merged)
      collect(value._zod.def)
      return
    }

    for (const item of Object.values(value)) collect(item)
  }
  collect(schema)
  return registry
}

function normalizeZodJsonSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeZodJsonSchema(item))
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry) =>
        (entry[0] === "exclusiveMaximum" || entry[0] === "exclusiveMinimum") && typeof entry[1] === "boolean"
          ? false
          : true,
      )
      .map(([key, item]) => [key, normalizeZodJsonSchema(item)]),
  )
}

function isJsonSchemaObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export const node = LayerNode.make({
  service: Service,
  layer,
  deps: [
    Config.node,
    Plugin.node,
    Question.node,
    Todo.node,
    Agent.node,
    Skill.node,
    Session.node,
    BackgroundJob.node,
    Provider.node,
    LSP.node,
    Instruction.node,
    FSUtil.node,
    EventV2Bridge.node,
    httpClient,
    CrossSpawnSpawner.node,
    // W-3 / W-5：gh_pr_create 与 ci_status 需要跑 GitHub CLI 子命令
    AppProcess.node,
    Format.node,
    Truncate.node,
    RuntimeFlags.node,
    MCP.node,
    Database.node,
    Ripgrep.node,
    Worktree.node,
    CronScheduler.node,
    // P0-3：git 工具族依赖 Git.Service
    Git.node,
    // R-1：shell 工具在 init 阶段捕获 Permission.Service，用于按当前权限模式
    // 裁决 blocked / dangerous 命令。
    Permission.node,
  ] as any,
})

export * as ToolRegistry from "./registry"
