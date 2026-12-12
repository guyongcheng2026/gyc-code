import { LayerNode } from "@gyccode/core/effect/layer-node"
import path from "path"
import { Effect, Layer, Context, Schema } from "effect"
import { NamedError } from "@gyccode/core/util/error"
import type { Agent } from "@/agent/agent"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceState } from "@/effect/instance-state"
import { Global } from "@gyccode/core/global"
import { SkillPlugin } from "@gyccode/core/plugin/skill"
import { Permission } from "@/permission"
import { FSUtil } from "@gyccode/core/fs-util"
import { Config } from "@/config/config"
import { FrontmatterError } from "@gyccode/core/v1/config/error"
import { ConfigMarkdown } from "@/config/markdown"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Glob } from "@gyccode/core/util/glob"
import { Discovery } from "./discovery"
import { ComposeSkill } from "./compose"
import { skillsRoot } from "@/learning/paths"
import { isRecord } from "@/util/record"
import { escapeHtml } from "@/util/html"

const CLAUDE_EXTERNAL_DIR = ".claude"
const AGENTS_EXTERNAL_DIR = ".agents"
const CODEX_EXTERNAL_DIR = ".codex"
const OPENCODE_EXTERNAL_DIR = ".opencode"
const EXTERNAL_SKILL_PATTERN = "skills/**/SKILL.md"
const GYCCODE_SKILL_PATTERN = "{skill,skills}/**/SKILL.md"
const SKILL_PATTERN = "**/SKILL.md"

// Built-in skill that ships with gyccode. The model's intuition for what an
// gyccode.json should look like is often wrong, and gyccode hard-fails on
// invalid config, so users hit cryptic startup errors. Loading this skill
// when the model is asked to touch gyccode's own config files gives it the
// actual schemas instead of guesses.
const CUSTOMIZE_GYCCODE_SKILL_NAME = "customize-gyccode"
const CUSTOMIZE_GYCCODE_SKILL_DESCRIPTION =
  "Use ONLY when the user is editing or creating gyccode's own configuration: gyccode.json, gyccode.jsonc, files under .gyccode/, or files under ~/.config/gyccode/. Also use when creating or fixing gyccode agents, subagents, skills, plugins, MCP servers, or permission rules. Do not use for the user's own application code, or for any project that is not configuring gyccode itself."
const CUSTOMIZE_GYCCODE_SKILL_BODY = SkillPlugin.CustomizeGyccodeContent

export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  location: Schema.String,
  content: Schema.String,
  hidden: Schema.optional(Schema.Boolean),
  // skill frontmatter 的 allowed-tools / model / effort：声明该技能期望的工具集
  // 与运行参数。allowed-tools 由 SkillTool 加载时回灌给模型（提示可用工具），
  // model / effort 作为元数据承载，供后续接入模型/effort 覆盖。
  allowedTools: Schema.optional(Schema.Array(Schema.String)),
  model: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
})
export type Info = Schema.Schema.Type<typeof Info>

const Issue = Schema.StructWithRest(
  Schema.Struct({
    message: Schema.String,
    path: Schema.Array(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)

function isSkillFrontmatter(data: unknown): data is { name: string; description?: string } {
  return (
    isRecord(data) &&
    typeof data.name === "string" &&
    (data.description === undefined || typeof data.description === "string")
  )
}

/** 解析 frontmatter 的 allowed-tools：支持 YAML 数组或逗号分隔字符串。 */
function parseAllowedTools(data: Record<string, unknown>): string[] | undefined {
  const raw = data["allowed-tools"]
  if (raw === undefined) return undefined
  if (Array.isArray(raw)) {
    const tools = raw.filter((x): x is string => typeof x === "string")
    return tools.length > 0 ? tools : undefined
  }
  if (typeof raw === "string") {
    const tools = raw.split(",").map((s) => s.trim()).filter(Boolean)
    return tools.length > 0 ? tools : undefined
  }
  return undefined
}

function optionalString(data: Record<string, unknown>, key: string): string | undefined {
  const raw = data[key]
  return typeof raw === "string" && raw.length > 0 ? raw : undefined
}

export class InvalidError extends Schema.TaggedErrorClass<InvalidError>()("SkillInvalidError", {
  path: Schema.String,
  message: Schema.optional(Schema.String),
  issues: Schema.optional(Schema.Array(Issue)),
}) {}

export class NameMismatchError extends Schema.TaggedErrorClass<NameMismatchError>()("SkillNameMismatchError", {
  path: Schema.String,
  expected: Schema.String,
  actual: Schema.String,
}) {}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Skill.NotFoundError", {
  name: Schema.String,
  available: Schema.Array(Schema.String),
}) {
  override get message() {
    return `Skill "${this.name}" not found. Available skills: ${this.available.join(", ") || "none"}`
  }
}

type State = {
  skills: Record<string, Info>
  dirs: Set<string>
}

type DiscoveryState = {
  matches: string[]
  dirs: string[]
  hidden: string[]
}

type ScanState = {
  matches: Set<string>
  dirs: Set<string>
  hidden: Set<string>
}

export interface Interface {
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly require: (name: string) => Effect.Effect<Info, NotFoundError>
  readonly all: () => Effect.Effect<Info[]>
  readonly dirs: () => Effect.Effect<string[]>
  readonly available: (agent?: Agent.Info) => Effect.Effect<Info[]>
}

const add = Effect.fnUntraced(function* (
  state: State,
  match: string,
  events: EventV2Bridge.Service["Service"],
  hidden?: boolean,
) {
  const md = yield* Effect.tryPromise({
    try: () => ConfigMarkdown.parse(match),
    catch: (err) => err,
  }).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (err) {
        const message = FrontmatterError.isInstance(err) ? err.data.message : `Failed to parse skill ${match}`
        const { Session } = yield* Effect.promise(() => import("@/session/session"))
        yield* events.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() })
        yield* Effect.logError("failed to load skill", { skill: match, error: err })
        return undefined
      }),
    ),
  )

  if (!md) return

  if (!isSkillFrontmatter(md.data)) return

  const existing = state.skills[md.data.name]
  if (existing) {
    yield* Effect.logWarning("duplicate skill name", {
      name: md.data.name,
      existing: existing.location,
      duplicate: match,
    })
  }

  state.dirs.add(path.dirname(match))
  const data = isRecord(md.data) ? md.data : {}
  const allowedTools = parseAllowedTools(data)
  const model = optionalString(data, "model")
  const effort = optionalString(data, "effort")
  state.skills[md.data.name] = {
    name: md.data.name,
    description: md.data.description,
    location: match,
    content: md.content,
    ...(hidden ? { hidden: true } : {}),
    ...(allowedTools ? { allowedTools } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  }
})

const scan = Effect.fnUntraced(function* (
  state: ScanState,
  root: string,
  pattern: string,
  opts?: { dot?: boolean; scope?: string; hidden?: boolean },
) {
  const matches = yield* Effect.tryPromise({
    try: () =>
      Glob.scan(pattern, {
        cwd: root,
        absolute: true,
        include: "file",
        symlink: true,
        dot: opts?.dot,
      }),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) => {
      if (!opts?.scope) return Effect.die(error)
      return Effect.logError(`failed to scan ${opts.scope} skills`, { dir: root, error: error }).pipe(
        Effect.as([] as string[]),
      )
    }),
  )

  for (const match of matches) {
    state.matches.add(match)
    state.dirs.add(path.dirname(match))
    if (opts?.hidden) state.hidden.add(match)
  }
})

const discoverSkills = Effect.fnUntraced(function* (
  config: Config.Interface,
  discovery: Discovery.Interface,
  fsys: FSUtil.Interface,
  global: Global.Interface,
  disableExternalSkills: boolean,
  disableClaudeCodeSkills: boolean,
  disableCodexSkills: boolean,
  disableOpenCodeSkills: boolean,
  disableComposeSkills: boolean,
  disableLearnedSkills: boolean,
  directory: string,
  worktree: string,
) {
  // 审查修复：safe-mode 禁用全部自定义技能（项目/插件/外部/学习），只保留内置，
  // 与 config 层清空 plugin/hooks/command 的语义保持一致。
  if (process.env.GYC_SAFE_MODE === "1") {
    return { matches: [], dirs: [], hidden: [] } satisfies DiscoveryState
  }
  const state: ScanState = { matches: new Set(), dirs: new Set(), hidden: new Set() }

  const externalDirs: string[] = []
  if (!disableExternalSkills) {
    if (!disableClaudeCodeSkills) externalDirs.push(CLAUDE_EXTERNAL_DIR)
    externalDirs.push(AGENTS_EXTERNAL_DIR)
    if (!disableCodexSkills) externalDirs.push(CODEX_EXTERNAL_DIR)
    if (!disableOpenCodeSkills) externalDirs.push(OPENCODE_EXTERNAL_DIR)

    for (const dir of externalDirs) {
      const root = path.join(global.home, dir)
      if (!(yield* fsys.isDir(root))) continue
      yield* scan(state, root, EXTERNAL_SKILL_PATTERN, { dot: true, scope: "global" })
    }

    const upDirs = yield* fsys
      .up({ targets: externalDirs, start: directory, stop: worktree })
      .pipe(Effect.catch(() => Effect.succeed([] as string[])))

    for (const root of upDirs) {
      yield* scan(state, root, EXTERNAL_SKILL_PATTERN, { dot: true, scope: "project" })
    }
  }

  const configDirs = yield* config.directories()
  for (const dir of configDirs) {
    yield* scan(state, dir, GYCCODE_SKILL_PATTERN)
    // 声明式插件 skills：.gyccode/{plugin,plugins}/*/skills/**/SKILL.md。
    // 用 scope 标记使目录缺失时降级为空扫描（记日志）而非 die，插件目录可选。
    for (const sub of ["plugin", "plugins"]) {
      yield* scan(state, path.join(dir, sub), "*/skills/**/SKILL.md", { scope: "plugin" })
    }
  }

  const cfg = yield* config.get()
  for (const item of cfg.skills?.paths ?? []) {
    const expanded = item.startsWith("~/") ? path.join(global.home, item.slice(2)) : item
    const dir = path.isAbsolute(expanded) ? expanded : path.join(directory, expanded)
    if (!(yield* fsys.isDir(dir))) {
      yield* Effect.logWarning("skill path not found", { path: dir })
      continue
    }

    yield* scan(state, dir, SKILL_PATTERN)
  }

  for (const url of cfg.skills?.urls ?? []) {
    const pulledDirs = yield* discovery.pull(url)
    for (const dir of pulledDirs) {
      yield* scan(state, dir, SKILL_PATTERN)
    }
  }

  // Built-in compose skills: extracted on first run, registered hidden so they
  // only surface in Compose mode via the injected <compose_skills> block.
  if (!disableComposeSkills) {
    yield* ComposeSkill.extractComposeSkills(fsys, true)
    const root = ComposeSkill.composeRoot()
    if (yield* fsys.isDir(root)) {
      yield* scan(state, root, SKILL_PATTERN, { dot: true, scope: "compose", hidden: true })
    }
  }

  // 沉淀闭环自建技能：落在 GYC_HOME/skills，与 bundled/compose 只读集物理隔离。
  // 这些技能不设 hidden——它们是常规可用技能，应当出现在 available_skills 中。
  if (!disableLearnedSkills) {
    const learnedRoot = skillsRoot()
    if (yield* fsys.isDir(learnedRoot)) {
      yield* scan(state, learnedRoot, SKILL_PATTERN, { dot: true, scope: "learned" })
    }
  }

  return {
    matches: Array.from(state.matches),
    dirs: Array.from(state.dirs),
    hidden: Array.from(state.hidden),
  }
})

const loadSkills = Effect.fnUntraced(function* (
  state: State,
  discovered: DiscoveryState,
  events: EventV2Bridge.Service["Service"],
) {
  const discoveredHidden = new Set(discovered.hidden)
  yield* Effect.forEach(discovered.matches, (match) => add(state, match, events, discoveredHidden.has(match)), {
    concurrency: "unbounded",
    discard: true,
  })

  yield* Effect.logInfo("init", { count: Object.keys(state.skills).length })
})

export class Service extends Context.Service<Service, Interface>()("@gyccode/Skill") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const discovery = yield* Discovery.Service
    const config = yield* Config.Service
    const events = yield* EventV2Bridge.Service
    const fsys = yield* FSUtil.Service
    const global = yield* Global.Service
    const flags = yield* RuntimeFlags.Service
    const discovered = yield* InstanceState.make(
      Effect.fn("Skill.discovery")(function* (ctx) {
        return yield* discoverSkills(
          config,
          discovery,
          fsys,
          global,
          flags.disableExternalSkills,
          flags.disableClaudeCodeSkills,
          flags.disableCodexSkills,
          flags.disableOpenCodeSkills,
          flags.disableComposeSkills,
          flags.disableLearnedSkills,
          ctx.directory,
          ctx.worktree,
        )
      }),
    )
    const state = yield* InstanceState.make(
      Effect.fn("Skill.state")(function* () {
        const s: State = { skills: {}, dirs: new Set() }
        // Register the built-in skill BEFORE disk discovery so a user-disk
        // skill with the same name can override it.
        s.skills[CUSTOMIZE_GYCCODE_SKILL_NAME] = {
          name: CUSTOMIZE_GYCCODE_SKILL_NAME,
          description: CUSTOMIZE_GYCCODE_SKILL_DESCRIPTION,
          location: "<built-in>",
          content: CUSTOMIZE_GYCCODE_SKILL_BODY,
        }
        yield* loadSkills(s, yield* InstanceState.get(discovered), events)
        return s
      }),
    )

    const get = Effect.fn("Skill.get")(function* (name: string) {
      const s = yield* InstanceState.get(state).pipe(Effect.orDie)
      return s.skills[name]
    })

    const require = Effect.fn("Skill.require")(function* (name: string) {
      const s = yield* InstanceState.get(state).pipe(Effect.orDie)
      const info = s.skills[name]
      if (info) return info
      return yield* new NotFoundError({ name, available: Object.keys(s.skills).toSorted() })
    })

    const all = Effect.fn("Skill.all")(function* () {
      const s = yield* InstanceState.get(state).pipe(Effect.orDie)
      return Object.values(s.skills)
    })

    const dirs = Effect.fn("Skill.dirs")(function* () {
      return (yield* InstanceState.get(discovered).pipe(Effect.orDie)).dirs
    })

    const available = Effect.fn("Skill.available")(function* (agent?: Agent.Info) {
      const s = yield* InstanceState.get(state).pipe(Effect.orDie)
      const list = Object.values(s.skills)
        .filter((skill) => skill.hidden !== true)
        .toSorted((a, b) => a.name.localeCompare(b.name))
      if (!agent) return list
      return list.filter((skill) => Permission.evaluate("skill", skill.name, agent.permission).action !== "deny")
    })

    return Service.of({ get, require, all, dirs, available })
  }),
)

export function fmt(list: Info[], opts: { verbose: boolean }) {
  const described = list.filter((skill) => skill.description !== undefined)
  if (described.length === 0) return "No skills are currently available."
  if (opts.verbose) {
    return [
      "<available_skills>",
      ...described
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .flatMap((skill) => [
          "  <skill>",
          `    <name>${skill.name}</name>`,
          `    <description>${skill.description}</description>`,
          `    <location>${escapeHtml(skill.location)}</location>`,
          "  </skill>",
        ]),
      "</available_skills>",
    ].join("\n")
  }

  return [
    "## Available Skills",
    ...described
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .map((skill) => `- **${skill.name}**: ${skill.description}`),
  ].join("\n")
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Discovery.node, Config.node, EventV2Bridge.node, FSUtil.node, Global.node, RuntimeFlags.node],
})

export * as Skill from "."
