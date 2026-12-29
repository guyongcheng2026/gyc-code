import { LayerNode } from "@gyccode/core/effect/layer-node"
import path from "path"
import { InstanceState } from "@/effect/instance-state"
import { EffectBridge } from "@/effect/bridge"
import type { InstanceContext } from "@/project/instance-context"
import { Effect, Layer, Context, Schema } from "effect"
import { Config } from "@/config/config"
import { MCP } from "../mcp"
import { Skill } from "../skill"
import { Glob } from "@gyccode/core/util/glob"
import { ConfigMarkdown } from "@/config/markdown"
import { isRecord } from "@/util/record"
import PROMPT_INITIALIZE from "./template/initialize.txt"
import PROMPT_REVIEW from "./template/review.txt"
import PROMPT_SKILL_CREATE from "./template/skill-create.txt"
import PROMPT_PLAN from "./template/plan.txt"
import PROMPT_STATUS from "./template/status.txt"
import PROMPT_RSI from "./template/rsi.txt"
import { LegacyEvent } from "@gyccode/schema/legacy-event"

type State = {
  commands: Record<string, Info>
}

export const Event = {
  Executed: LegacyEvent.CommandExecuted,
}

export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  source: Schema.optional(Schema.Literals(["command", "mcp", "skill"])),
  // Some command templates are lazy promises from MCP prompt resolution.
  template: Schema.Unknown,
  subtask: Schema.optional(Schema.Boolean),
  hints: Schema.Array(Schema.String),
}).annotate({ identifier: "Command" })

export type Info = Omit<Schema.Schema.Type<typeof Info>, "template"> & { template: Promise<string> | string }

export function hints(template: string) {
  const result: string[] = []
  const numbered = template.match(/\$\d+/g)
  if (numbered) {
    for (const match of [...new Set(numbered)].sort()) result.push(match)
  }
  if (template.includes("$ARGUMENTS")) result.push("$ARGUMENTS")
  return result
}

export const Default = {
  INIT: "init",
  REVIEW: "review",
  SKILL_CREATE: "skill-create",
  PLAN: "plan",
  STATUS: "status",
  RSI: "rsi",
  TEST: "test",
  LINT: "lint",
  TYPECHECK: "typecheck",
  BUILD: "build",
  COMMIT: "commit",
  PR: "pr",
  BRANCH: "branch",
  DIFF: "diff",
  LOG: "log",
  SESSION: "session",
  CONTEXT: "context",
  DOCTOR: "doctor",
  STATS: "stats",
  COST: "cost",
  MEMORY: "memory",
  AGENT: "agent",
  MODEL: "model",
  MCP: "mcp",
  SKILL: "skill",
  PLUGIN: "plugin",
  WORKFLOW: "workflow",
  TASK: "task",
  DEBUG: "debug",
  CONFIG: "config",
  EXPORT: "export",
  RESET: "reset",
  CLEAR: "clear",
  SHARE: "share",
  FORK: "fork",
  CONTINUE: "continue",
  APPROVE: "approve",
  REVIEW_CODE: "review-code",
  SUMMARIZE: "summarize",
  EXPLAIN: "explain",
  TODO: "todo",
} as const

export interface Interface {
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly list: () => Effect.Effect<Info[]>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/Command") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const mcp = yield* MCP.Service
    const skill = yield* Skill.Service

    const init = Effect.fn("Command.state")(function* (ctx: InstanceContext) {
      const cfg = yield* config.get()
      const bridge = yield* EffectBridge.make()
      const commands: Record<string, Info> = {}

      commands[Default.INIT] = {
        name: Default.INIT,
        description: "引导式 AGENTS.md 配置",
        source: "command",
        get template() {
          return PROMPT_INITIALIZE.replace("${path}", ctx.worktree)
        },
        hints: hints(PROMPT_INITIALIZE),
      }
      commands[Default.REVIEW] = {
        name: Default.REVIEW,
        description: "审查更改 [commit | branch | pr]，默认为未提交的更改",
        source: "command",
        get template() {
          return PROMPT_REVIEW.replace("${path}", ctx.worktree)
        },
        subtask: true,
        hints: hints(PROMPT_REVIEW),
      }

      commands[Default.SKILL_CREATE] = {
        name: Default.SKILL_CREATE,
        description: "创建可复用技能：引导生成 .gyccode/skills/<name>/SKILL.md（声明 --global 时写入全局技能目录）",
        source: "command",
        get template() {
          return PROMPT_SKILL_CREATE
        },
        hints: hints(PROMPT_SKILL_CREATE),
      }

      commands[Default.PLAN] = {
        name: Default.PLAN,
        description: "计划模式：先探索并输出实现计划，不编辑文件",
        source: "command",
        get template() {
          return PROMPT_PLAN
        },
        hints: hints(PROMPT_PLAN),
      }

      commands[Default.STATUS] = {
        name: Default.STATUS,
        description: "查看项目状态：git 状态、后台任务、进行中的 todo",
        source: "command",
        get template() {
          return PROMPT_STATUS.replace("${path}", ctx.worktree)
        },
        hints: hints(PROMPT_STATUS),
      }

      commands[Default.RSI] = {
        name: Default.RSI,
        description: "RSI 递归自我改进：沙箱→快照→修改→验证→审批（五阶段流程）",
        source: "command",
        get template() {
          return PROMPT_RSI
        },
        subtask: true,
        hints: hints(PROMPT_RSI),
      }

      commands[Default.TEST] = {
        name: Default.TEST,
        description: "运行项目测试并报告结果，失败时分析原因并建议修复",
        source: "command",
        get template() {
          return "帮我运行项目的测试（bun test），并把全部结果汇报给我。如有失败，请分析失败原因并给出修复建议。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我运行项目的测试（bun test），并把全部结果汇报给我。如有失败，请分析失败原因并给出修复建议。$ARGUMENTS"),
      }

      commands[Default.LINT] = {
        name: Default.LINT,
        description: "运行代码检查，列出问题并给出修复建议",
        source: "command",
        get template() {
          return "帮我运行代码检查（ESLint/biome），把发现的问题列出来并给出修复建议。$ARGUMENTS"
        },
        hints: hints("帮我运行代码检查（ESLint/biome），把发现的问题列出来并给出修复建议。$ARGUMENTS"),
      }

      commands[Default.TYPECHECK] = {
        name: Default.TYPECHECK,
        description: "运行 TypeScript 类型检查，报告类型错误并建议修复",
        source: "command",
        get template() {
          return "帮我运行 TypeScript 类型检查（bun run typecheck），把类型错误汇报并建议修复。$ARGUMENTS"
        },
        hints: hints("帮我运行 TypeScript 类型检查（bun run typecheck），把类型错误汇报并建议修复。$ARGUMENTS"),
      }

      commands[Default.BUILD] = {
        name: Default.BUILD,
        description: "运行项目构建并报告结果，失败时分析原因",
        source: "command",
        get template() {
          return "帮我运行项目构建（bun run build），并把构建结果汇报给我。如有失败，请分析原因。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我运行项目构建（bun run build），并把构建结果汇报给我。如有失败，请分析原因。$ARGUMENTS"),
      }

      commands[Default.COMMIT] = {
        name: Default.COMMIT,
        description: "将已暂存的更改提交到 Git，需要提供提交信息",
        source: "command",
        get template() {
          return "帮我把已暂存的更改提交到 Git，提交信息为：$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我把已暂存的更改提交到 Git，提交信息为：$ARGUMENTS"),
      }

      commands[Default.PR] = {
        name: Default.PR,
        description: "创建或查看合并请求（Pull Request / MR）",
        source: "command",
        get template() {
          return "帮我创建或查看合并请求（Pull Request / MR）。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我创建或查看合并请求（Pull Request / MR）。$ARGUMENTS"),
      }

      commands[Default.BRANCH] = {
        name: Default.BRANCH,
        description: "Git 分支操作：列出、创建、切换或删除分支",
        source: "command",
        get template() {
          return "帮我进行 Git 分支操作：列出、创建、切换或删除分支。$ARGUMENTS"
        },
        hints: hints("帮我进行 Git 分支操作：列出、创建、切换或删除分支。$ARGUMENTS"),
      }

      commands[Default.DIFF] = {
        name: Default.DIFF,
        description: "查看当前工作区与暂存区的文件差异",
        source: "command",
        get template() {
          return "帮我查看当前工作区与暂存区的文件差异。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我查看当前工作区与暂存区的文件差异。$ARGUMENTS"),
      }

      commands[Default.LOG] = {
        name: Default.LOG,
        description: "查看 Git 提交历史",
        source: "command",
        get template() {
          return "帮我查看 Git 提交历史。$ARGUMENTS"
        },
        hints: hints("帮我查看 Git 提交历史。$ARGUMENTS"),
      }

      commands[Default.SESSION] = {
        name: Default.SESSION,
        description: "会话管理：列出、创建、切换、重命名或删除会话",
        source: "command",
        get template() {
          return "帮我管理会话：列出、创建、切换、重命名或删除会话。$ARGUMENTS"
        },
        hints: hints("帮我管理会话：列出、创建、切换、重命名或删除会话。$ARGUMENTS"),
      }

      commands[Default.CONTEXT] = {
        name: Default.CONTEXT,
        description: "查看当前会话的上下文摘要与已使用令牌",
        source: "command",
        get template() {
          return "帮我查看当前会话的上下文摘要与已使用令牌。$ARGUMENTS"
        },
        hints: hints("帮我查看当前会话的上下文摘要与已使用令牌。$ARGUMENTS"),
      }

      commands[Default.DOCTOR] = {
        name: Default.DOCTOR,
        description: "环境健康检查：依赖、端口、配置、网络连通性",
        source: "command",
        get template() {
          return "帮我做环境健康检查：依赖、端口、配置、网络连通性。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我做环境健康检查：依赖、端口、配置、网络连通性。$ARGUMENTS"),
      }

      commands[Default.STATS] = {
        name: Default.STATS,
        description: "查看令牌用量与成本统计（gyc stats）",
        source: "command",
        get template() {
          return "帮我查看令牌用量与成本统计（gyc stats）。$ARGUMENTS"
        },
        hints: hints("帮我查看令牌用量与成本统计（gyc stats）。$ARGUMENTS"),
      }

      commands[Default.COST] = {
        name: Default.COST,
        description: "查看任务级成本账本与对账（gyc task list / gyc stats --cost）",
        source: "command",
        get template() {
          return "帮我查看任务级成本账本与对账（gyc task list / gyc stats --cost）。$ARGUMENTS"
        },
        hints: hints("帮我查看任务级成本账本与对账（gyc task list / gyc stats --cost）。$ARGUMENTS"),
      }

      commands[Default.MEMORY] = {
        name: Default.MEMORY,
        description: "读取/写入跨会话记忆（gyc memory read/write）",
        source: "command",
        get template() {
          return "帮我读取或写入跨会话记忆（gyc memory read/write）。$ARGUMENTS"
        },
        hints: hints("帮我读取或写入跨会话记忆（gyc memory read/write）。$ARGUMENTS"),
      }

      commands[Default.AGENT] = {
        name: Default.AGENT,
        description: "切换或查看可用智能体（build/plan/general/explore/verification）",
        source: "command",
        get template() {
          return "帮我切换或查看可用智能体（build/plan/general/explore/verification）。$ARGUMENTS"
        },
        hints: hints("帮我切换或查看可用智能体（build/plan/general/explore/verification）。$ARGUMENTS"),
      }

      commands[Default.MODEL] = {
        name: Default.MODEL,
        description: "列出或切换可用模型与服务商（gyc models）",
        source: "command",
        get template() {
          return "帮我列出或切换可用模型与服务商（gyc models）。$ARGUMENTS"
        },
        hints: hints("帮我列出或切换可用模型与服务商（gyc models）。$ARGUMENTS"),
      }

      commands[Default.MCP] = {
        name: Default.MCP,
        description: "管理 MCP 服务器：列出、安装、授权、调试（gyc mcp）",
        source: "command",
        get template() {
          return "帮我管理 MCP 服务器：列出、安装、授权、调试（gyc mcp）。$ARGUMENTS"
        },
        hints: hints("帮我管理 MCP 服务器：列出、安装、授权、调试（gyc mcp）。$ARGUMENTS"),
      }

      commands[Default.SKILL] = {
        name: Default.SKILL,
        description: "管理技能：列出、创建、启用、归档（gyc skill / gyc learning）",
        source: "command",
        get template() {
          return "帮我管理技能：列出、创建、启用、归档（gyc skill / gyc learning）。$ARGUMENTS"
        },
        hints: hints("帮我管理技能：列出、创建、启用、归档（gyc skill / gyc learning）。$ARGUMENTS"),
      }

      commands[Default.PLUGIN] = {
        name: Default.PLUGIN,
        description: "管理插件：列出、安装、卸载（gyc plugin）",
        source: "command",
        get template() {
          return "帮我管理插件：列出、安装、卸载（gyc plugin）。$ARGUMENTS"
        },
        hints: hints("帮我管理插件：列出、安装、卸载（gyc plugin）。$ARGUMENTS"),
      }

      commands[Default.WORKFLOW] = {
        name: Default.WORKFLOW,
        description: "运行或查看工作流（gyc workflow defs/start/status/abort）",
        source: "command",
        get template() {
          return "帮我运行或查看工作流（gyc workflow defs/start/status/abort）。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我运行或查看工作流（gyc workflow defs/start/status/abort）。$ARGUMENTS"),
      }

      commands[Default.TASK] = {
        name: Default.TASK,
        description: "派发子智能体执行独立任务并等待返回结果",
        source: "command",
        get template() {
          return "帮我派发一个子智能体执行独立任务并等待返回结果。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我派发一个子智能体执行独立任务并等待返回结果。$ARGUMENTS"),
      }

      commands[Default.DEBUG] = {
        name: Default.DEBUG,
        description: "启动排错命令（gyc debug config/info/paths/startup/skill/agent/lsp/rg/snapshot/v2）",
        source: "command",
        get template() {
          return "帮我启动排错命令（gyc debug config/info/paths/startup/skill/agent/lsp/rg/snapshot/v2）。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我启动排错命令（gyc debug config/info/paths/startup/skill/agent/lsp/rg/snapshot/v2）。$ARGUMENTS"),
      }

      commands[Default.CONFIG] = {
        name: Default.CONFIG,
        description: "读取或修改系统配置项（gyc config）",
        source: "command",
        get template() {
          return "帮我读取或修改系统配置项（gyc config）。$ARGUMENTS"
        },
        hints: hints("帮我读取或修改系统配置项（gyc config）。$ARGUMENTS"),
      }

      commands[Default.EXPORT] = {
        name: Default.EXPORT,
        description: "导出会话（JSON/CSV）或成本账本（gyc export）",
        source: "command",
        get template() {
          return "帮我导出会话（JSON/CSV）或成本账本（gyc export）。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我导出会话（JSON/CSV）或成本账本（gyc export）。$ARGUMENTS"),
      }

      commands[Default.RESET] = {
        name: Default.RESET,
        description: "重置当前会话状态或清理临时状态",
        source: "command",
        get template() {
          return "帮我重置当前会话状态或清理临时状态。$ARGUMENTS"
        },
        hints: hints("帮我重置当前会话状态或清理临时状态。$ARGUMENTS"),
      }

      commands[Default.CLEAR] = {
        name: Default.CLEAR,
        description: "清空当前输入或屏幕内容",
        source: "command",
        get template() {
          return "帮我清空当前输入框或屏幕内容。$ARGUMENTS"
        },
        hints: hints("帮我清空当前输入框或屏幕内容。$ARGUMENTS"),
      }

      commands[Default.SHARE] = {
        name: Default.SHARE,
        description: "将当前会话或结果导出为可分享的形式",
        source: "command",
        get template() {
          return "帮我把当前会话或结果导出为可分享的形式。$ARGUMENTS"
        },
        hints: hints("帮我把当前会话或结果导出为可分享的形式。$ARGUMENTS"),
      }

      commands[Default.FORK] = {
        name: Default.FORK,
        description: "从当前会话派生一个子会话",
        source: "command",
        get template() {
          return "帮我从当前会话派生一个子会话。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我从当前会话派生一个子会话。$ARGUMENTS"),
      }

      commands[Default.CONTINUE] = {
        name: Default.CONTINUE,
        description: "继续上一轮被中断的任务",
        source: "command",
        get template() {
          return "帮我继续上一轮被中断的任务。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我继续上一轮被中断的任务。$ARGUMENTS"),
      }

      commands[Default.APPROVE] = {
        name: Default.APPROVE,
        description: "批准待处理的工具调用或权限请求",
        source: "command",
        get template() {
          return "帮我批准待处理的工具调用或权限请求。$ARGUMENTS"
        },
        hints: hints("帮我批准待处理的工具调用或权限请求。$ARGUMENTS"),
      }

      commands[Default.REVIEW_CODE] = {
        name: Default.REVIEW_CODE,
        description: "审查指定文件或更改的代码质量，给出问题与建议",
        source: "command",
        get template() {
          return "帮我审查指定文件或更改的代码质量，给出问题与建议。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我审查指定文件或更改的代码质量，给出问题与建议。$ARGUMENTS"),
      }

      commands[Default.SUMMARIZE] = {
        name: Default.SUMMARIZE,
        description: "将长文本或当前会话摘要为要点",
        source: "command",
        get template() {
          return "帮我把长文本或当前会话摘要为要点。$ARGUMENTS"
        },
        subtask: true,
        hints: hints("帮我把长文本或当前会话摘要为要点。$ARGUMENTS"),
      }

      commands[Default.EXPLAIN] = {
        name: Default.EXPLAIN,
        description: "解释指定代码或概念的工作原理",
        source: "command",
        get template() {
          return "帮我解释指定代码或概念的工作原理。$ARGUMENTS"
        },
        hints: hints("帮我解释指定代码或概念的工作原理。$ARGUMENTS"),
      }

      commands[Default.TODO] = {
        name: Default.TODO,
        description: "维护任务清单：新增、更新或查看任务进度",
        source: "command",
        get template() {
          return "帮我维护任务清单：新增、更新或查看任务进度。$ARGUMENTS"
        },
        hints: hints("帮我维护任务清单：新增、更新或查看任务进度。$ARGUMENTS"),
      }

      for (const [name, command] of Object.entries(cfg.command ?? {})) {
        commands[name] = {
          name,
          agent: command.agent,
          model: command.model,
          description: command.description,
          source: "command",
          get template() {
            return command.template
          },
          subtask: command.subtask,
          hints: hints(command.template),
        }
      }

      for (const [name, prompt] of Object.entries(yield* mcp.prompts())) {
        commands[name] = {
          name,
          source: "mcp",
          description: prompt.description,
          get template() {
            return bridge.promise(
              mcp
                .getPrompt(
                  prompt.client,
                  prompt.name,
                  prompt.arguments
                    ? Object.fromEntries(prompt.arguments.map((argument, i) => [argument.name, `$${i + 1}`]))
                    : {},
                )
                .pipe(
                  Effect.map(
                    (template) =>
                      template?.messages
                        .map((message) => (message.content.type === "text" ? message.content.text : ""))
                        .join("\n") || "",
                  ),
                ),
            )
          },
          hints: prompt.arguments?.map((_, i) => `$${i + 1}`) ?? [],
        }
      }

      for (const item of yield* skill.all()) {
        if (commands[item.name]) continue
        const dir = item.location === "<built-in>" ? undefined : path.dirname(item.location)
        commands[item.name] = {
          name: item.name,
          description: item.description,
          source: "skill",
          get template() {
            if (!dir) return item.content
            return [
              item.content,
              "",
              `Base directory for this skill: ${dir}`,
              "Relative paths in this skill (e.g., scripts/, references/) are relative to this base directory.",
            ].join("\n")
          },
          hints: [],
        }
      }

      // 声明式插件命令：扫描 .gyccode/{plugin,plugins}/*/commands/*.md。
      // 对标 Claude Code 的声明式 markdown 插件可提供 commands——插件目录里的
      // markdown 命令（frontmatter 声明 name/description）注册为斜杠命令。
      const dirs = yield* config.directories()
      for (const dir of dirs) {
        for (const sub of ["plugin", "plugins"]) {
          const root = path.join(dir, sub)
          const matches = yield* Effect.tryPromise({
            try: () => Glob.scan("*/commands/*.md", { cwd: root, absolute: true, dot: true, symlink: true }),
            catch: (error) => error,
          }).pipe(Effect.catch(() => Effect.succeed([] as string[])))
          for (const match of matches) {
            const md = yield* Effect.tryPromise({
              try: () => ConfigMarkdown.parse(match),
              catch: (error) => error,
            }).pipe(Effect.catch(() => Effect.succeed(undefined)))
            if (!md) continue
            if (!isRecord(md.data) || typeof md.data.name !== "string") continue
            const name = md.data.name
            if (commands[name]) continue
            // match = <pluginRoot>/commands/<file>.md，插件根目录即其上两级。
            const pluginRoot = path.dirname(path.dirname(match))
            commands[name] = {
              name,
              description: typeof md.data.description === "string" ? md.data.description : undefined,
              source: "command",
              get template() {
                // ${CLAUDE_PLUGIN_ROOT} → 插件根目录绝对路径，让命令能引用插件自身文件。
                return md.content.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, pluginRoot).trim()
              },
              hints: hints(md.content),
            }
          }
        }
      }

      return {
        commands,
      }
    })

    const state = yield* InstanceState.make<State>((ctx) => init(ctx))

    const get = Effect.fn("Command.get")(function* (name: string) {
      const s = yield* InstanceState.get(state)
      return s.commands[name]
    })

    const list = Effect.fn("Command.list")(function* () {
      const s = yield* InstanceState.get(state)
      return Object.values(s.commands)
    })

    return Service.of({ get, list })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [Config.node, MCP.node, Skill.node] })

export * as Command from "."
