import { LayerNode } from "@gyccode/core/effect/layer-node"
import { Context, Effect, Layer } from "effect"

import { InstanceState } from "@/effect/instance-state"

import PROMPT_ANTHROPIC from "./prompt/anthropic.txt"
import PROMPT_DEFAULT from "./prompt/default.txt"
import PROMPT_BEAST from "./prompt/beast.txt"
import PROMPT_GEMINI from "./prompt/gemini.txt"
import PROMPT_GPT from "./prompt/gpt.txt"
import PROMPT_ASTRA from "./prompt/gpt-astra.txt"
import PROMPT_KIMI from "./prompt/kimi.txt"

import PROMPT_CODEX from "./prompt/codex.txt"
import PROMPT_TRINITY from "./prompt/trinity.txt"
import { composeVariant } from "./prompt/compose"
import type { Provider } from "@/provider/provider"
import type { Agent } from "@/agent/agent"
import { Permission } from "@/permission"
import { Skill } from "@/skill"
import { AbsolutePath } from "@gyccode/core/schema"
import { Location } from "@gyccode/core/location"
import { LocationServiceMap, locationServiceMapLayer } from "@gyccode/core/location-services"
import { Reference } from "@gyccode/core/reference"
import { MCP } from "@/mcp"
import { PermissionV1 } from "@gyccode/core/v1/permission"
import {
  formatMemoriesForPrompt,
  searchMemories,
  getMemoryAgeMs,
  isTrivialPrompt,
  MEMORY_INJECTION_BUDGET,
} from "../memory/memory-bridge"
import { formatUserModelForPrompt, readUserModelCached, USER_MODEL_INJECTION_BUDGET } from "../memory/user-model"

export function provider(model: Provider.Model) {
  if (model.api.id.includes("gpt-4") || model.api.id.includes("o1") || model.api.id.includes("o3"))
    return [composeVariant(PROMPT_BEAST)]
  if (model.api.id.includes("gpt")) {
    if (model.api.id.includes("gpt-6")) return [composeVariant(PROMPT_ASTRA)]
    if (model.api.id.includes("codex")) {
      return [composeVariant(PROMPT_CODEX)]
    }
    return [composeVariant(PROMPT_GPT)]
  }
  if (model.api.id.includes("gemini-")) return [composeVariant(PROMPT_GEMINI)]
  if (model.api.id.includes("claude")) return [composeVariant(PROMPT_ANTHROPIC)]
  if (model.api.id.toLowerCase().includes("trinity")) return [composeVariant(PROMPT_TRINITY)]
  if (model.api.id.toLowerCase().includes("kimi")) return [composeVariant(PROMPT_KIMI)]
  return [composeVariant(PROMPT_DEFAULT)]
}

export interface Interface {
  readonly environment: (model: Provider.Model) => Effect.Effect<string[]>
  readonly skills: (agent: Agent.Info) => Effect.Effect<string | undefined>
  readonly mcp: (agent: Agent.Info, permission?: PermissionV1.Ruleset) => Effect.Effect<string | undefined>
  readonly memory: (query: string, sessionID: string) => Effect.Effect<string | undefined>
  // 谷总画像独立成段，与记忆段分开注入——一个回答「谷总是谁」，一个回答「发生过什么」。
  readonly userModel: () => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/SystemPrompt") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const skill = yield* Skill.Service
    const mcp = yield* MCP.Service
    const locations = yield* LocationServiceMap.Service

    // 会话级记忆缓存：同一会话内固定记忆注入，避免随每条消息的检索 query
    // 变化破坏系统提示的字节稳定性（prompt-cache 前缀友好）。
    // TTL 取 24h（会话通常 <24h，等同会话级固定）：短 TTL（30min）会在过期后
    // 重算记忆，使第一条 user 消息的注入内容变化，进而整段折断前缀缓存。
    const memoryCache = new Map<string, { time: number; value: string | undefined }>()
    const MEMORY_CACHE_TTL_MS = 24 * 60 * 60 * 1000
    const MEMORY_CACHE_MAX = 64

    return Service.of({
      environment: Effect.fn("SystemPrompt.environment")(function* (model: Provider.Model) {
        const ctx = yield* InstanceState.context
        const references = yield* Effect.gen(function* () {
          return (yield* (yield* Reference.Service).list()).filter((reference) => reference.description !== undefined)
        }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(ctx.directory) }))))
        return [
          [
            `You are powered by the model named ${model.api.id}. The exact model ID is ${model.providerID}/${model.api.id}`,
            `Here is some useful information about the environment you are running in:`,
            `<env>`,
            `  Working directory: ${ctx.directory}`,
            `  Workspace root folder: ${ctx.worktree}`,
            `  Is directory a git repo: ${ctx.project.vcs === "git" ? "yes" : "no"}`,
            `  Platform: ${process.platform}`,
            `</env>`,
          ].join("\n"),
          references.length === 0
            ? undefined
            : [
                "Project references provide additional directories that can be accessed when relevant.",
                "<available_references>",
                ...references
                  .toSorted((a, b) => a.name.localeCompare(b.name))
                  .flatMap((reference) => [
                    "  <reference>",
                    `    <name>${reference.name}</name>`,
                    `    <path>${reference.path}</path>`,
                    ...(reference.description === undefined
                      ? []
                      : [`    <description>${reference.description}</description>`]),
                    "  </reference>",
                  ]),
                "</available_references>",
              ].join("\n"),
        ].filter((part): part is string => part !== undefined)
      }),

      skills: Effect.fn("SystemPrompt.skills")(function* (agent: Agent.Info) {
        if (Permission.disabled(["skill"], agent.permission).has("skill")) return

        const list = yield* skill.available(agent)

        return [
          "Skills provide specialized instructions and workflows for specific tasks.",
          "Use the skill tool to load a skill when a task matches its description.",
          Skill.fmt(list, { verbose: false }),
        ].join("\n")
      }),

      mcp: Effect.fn("SystemPrompt.mcp")(function* (agent: Agent.Info, permission?: PermissionV1.Ruleset) {
        const ruleset = Permission.merge(agent.permission, permission ?? [])
        const instructions = (yield* mcp.instructions()).filter(
          (item) => item.tools.length === 0 || Permission.disabled(item.tools, ruleset).size < item.tools.length,
        )
        if (instructions.length === 0) return

        // MCP 指令总长预算：防止服务器指令无上限膨胀系统提示词
        const maxInstructions = 4_096
        const blocks: string[] = []
        let total = 0
        for (const item of instructions) {
          const block = [
            `  <server name="${item.name}">`,
            ...item.instructions.split("\n").map((line) => `    ${line}`),
            "  </server>",
          ].join("\n")
          if (blocks.length === 0 || total + block.length <= maxInstructions) {
            blocks.push(block)
            total += block.length
          } else {
            break
          }
        }

        return [
          "<mcp_instructions>",
          ...blocks,
          "</mcp_instructions>",
        ].join("\n")
      }),

      memory: Effect.fn("SystemPrompt.memory")(function* (query: string, sessionID: string) {
        // 审查修复：safe-mode 不注入记忆，确保最小化复现不受历史内容影响
        if (process.env.GYC_SAFE_MODE === "1") return undefined
        // 缓存值由本次 query 检索而来，键必须带上 query：只按 sessionID 缓存时，
        // TTL 窗口内换话题会继续注入上一轮问题检索到的记忆片段。
        // （prompt 层会话级冻结后本函数每会话通常仅首轮调用；键带 query 保留用于
        //   冻结定型前的 TTL 窗口与冻结失效重取，防止换话题注入旧检索结果。）
        const cacheKey = `${sessionID}\u0000${query}`
        const cached = memoryCache.get(cacheKey)
        if (cached) {
          if (Date.now() - cached.time < MEMORY_CACHE_TTL_MS) {
            // LRU refresh: move the hit entry to the most-recently-used slot.
            memoryCache.delete(cacheKey)
            memoryCache.set(cacheKey, cached)
            return cached.value
          }
          memoryCache.delete(cacheKey) // expired entry; drop before recompute
        }
        if (!query.trim()) return
        // 寒暄/确认/斜杠命令不检索：避免把陈旧记忆注入到一词回复，带偏本轮。
        // （检索结果缓存已由下方 (sessionID, query) 键控的 LRU+TTL 承担，无需额外预取。）
        if (isTrivialPrompt(query)) return
        const entries = yield* Effect.promise(() => searchMemories(query))
        if (entries.length > 0) {
          // Per-turn retrieval detail; DEBUG keeps the default log quiet.
          yield* Effect.logDebug("SystemPrompt.memory", { query: query.slice(0, 80), hits: entries.length })
        }
        const ageMs = yield* Effect.promise(() => getMemoryAgeMs())
        const value = formatMemoriesForPrompt(entries, MEMORY_INJECTION_BUDGET, ageMs)
        // LRU eviction: drop only the least-recently-used entry instead of
        // clearing the whole cache, which would tank the hit rate.
        if (memoryCache.size >= MEMORY_CACHE_MAX) {
          const oldest = memoryCache.keys().next().value
          if (oldest !== undefined) memoryCache.delete(oldest)
        }
        memoryCache.set(cacheKey, { time: Date.now(), value })
        return value
      }),

      userModel: Effect.fn("SystemPrompt.userModel")(function* () {
        // 审查修复：safe-mode 不注入画像，避免排障时被自定义内容污染
        if (process.env.GYC_SAFE_MODE === "1") return undefined
        const entries = yield* Effect.promise(() => readUserModelCached())
        return formatUserModelForPrompt(entries, USER_MODEL_INJECTION_BUDGET)
      }),
    })
  }),
)

const locationServiceMapNode = LayerNode.make({
  service: LocationServiceMap.Service,
  layer: locationServiceMapLayer,
  deps: [],
})

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Skill.node, MCP.node, locationServiceMapNode],
})

export * as SystemPrompt from "./system"
