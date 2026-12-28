import { LayerNode } from "@gyccode/core/effect/layer-node"
import { httpClient } from "@gyccode/core/effect/app-node-platform"
import { serviceUse } from "@gyccode/core/effect/service-use"
import path from "path"
import { pathToFileURL } from "url"
import os from "os"
import { mergeDeep } from "remeda"
import { Global } from "@gyccode/core/global"
import fsNode from "fs/promises"
import { Flag } from "@gyccode/core/flag/flag"
import { Auth } from "../auth"
import { Env } from "../env"
import { applyEdits, modify } from "jsonc-parser"
import { InstallationLocal, InstallationVersion } from "@gyccode/core/installation/version"
import { existsSync } from "fs"
import { Glob } from "@gyccode/core/util/glob"
import { Account } from "@/account/account"
import { isRecord } from "@/util/record"
import type { ConsoleState } from "@gyccode/core/v1/config/console-state"
import { FSUtil } from "@gyccode/core/fs-util"
import { InstanceState } from "@/effect/instance-state"
import { Context, Duration, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { EffectFlock } from "@gyccode/core/util/effect-flock"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { ConfigV1 } from "@gyccode/core/v1/config/config"
import { RemoteAuthError } from "@gyccode/core/v1/config/error"
import { ConfigPermissionV1 } from "@gyccode/core/v1/config/permission"
import { ConfigMCPV1 } from "@gyccode/core/v1/config/mcp"
import { ConfigPluginV1 } from "@gyccode/core/v1/config/plugin"
import { ConfigAgent } from "./agent"
import { ConfigCommand } from "./command"
import { ConfigManaged } from "./managed"
import { ConfigParse } from "./parse"
import { ConfigPaths } from "./paths"
import { ConfigPlugin } from "./plugin"
import { ConfigVariable } from "./variable"
import { Npm } from "@gyccode/core/npm"
import { withTransientReadRetry } from "@/util/effect-http-client"

// Custom merge function that concatenates array fields instead of replacing them
// Keep remeda's deep conditional merge type out of hot config-loading paths; TS profiling showed it dominates here.
function mergeConfig(target: Info, source: Info): Info {
  return mergeDeep(target, source) as Info
}

function mergeConfigConcatArrays(target: Info, source: Info): Info {
  const merged = mergeConfig(target, source)
  if (target.instructions && source.instructions) {
    merged.instructions = Array.from(new Set([...target.instructions, ...source.instructions]))
  }
  // plugin 列表同理：用深合并会被后者整体替换，用户在另一份配置里声明的插件会静默消失。
  const targetPlugin = (target as Record<string, unknown>)["plugin"]
  const sourcePlugin = (source as Record<string, unknown>)["plugin"]
  if (Array.isArray(targetPlugin) && Array.isArray(sourcePlugin)) {
    ;(merged as Record<string, unknown>)["plugin"] = Array.from(new Set([...targetPlugin, ...sourcePlugin]))
  }
  return merged
}

function normalizeLoadedConfig(data: unknown) {
  if (!isRecord(data)) return data
  const copy = { ...data }
  const hadLegacy = "theme" in copy || "keybinds" in copy || "tui" in copy
  if (!hadLegacy) return copy
  delete copy.theme
  delete copy.keybinds
  delete copy.tui
  return copy
}

async function substituteWellKnownRemoteConfig(input: {
  value: unknown
  dir: string
  source: string
  env: Record<string, string>
}) {
  if (!isRecord(input.value) || typeof input.value.url !== "string") return undefined

  const url = await ConfigVariable.substitute({
    text: input.value.url,
    type: "virtual",
    dir: input.dir,
    source: input.source,
    env: input.env,
  })
  const headers = isRecord(input.value.headers)
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(input.value.headers)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string")
            .map(async ([key, value]) => [
              key,
              await ConfigVariable.substitute({
                text: value,
                type: "virtual",
                dir: input.dir,
                source: input.source,
                env: input.env,
              }),
            ]),
        ),
      )
    : undefined

  return { url, headers }
}

async function resolveLoadedPlugins<T extends { plugin?: ConfigPluginV1.Spec[] }>(config: T, filepath: string) {
  if (!config.plugin) return config
  for (let i = 0; i < config.plugin.length; i++) {
    // Normalize path-like plugin specs while we still know which config file declared them.
    // This prevents `./plugin.ts` from being reinterpreted relative to some later merge location.
    const spec = config.plugin[i]
    if (spec === undefined) continue
    config.plugin[i] = await ConfigPlugin.resolvePluginSpec(spec, filepath)
  }
  return config
}

/**
 * 把 Claude Code 风格的 `.mcp.json` 的 `mcpServers` 转成 gyc 的 `ConfigMCPV1.Info`。
 *
 * 输入形如 `{ command: "npx", args: ["-y", "..."], env: {...} }`（stdio）或
 * `{ url: "https://...", headers: {...} }`（remote）。gyc 的 local 用单个
 * `command: string[]`（命令 + 参数合并），故这里做一次形状归一化。无法识别的
 * 条目直接跳过，不因单个非法服务器阻断整份配置。
 */
export function convertMcpJsonServers(servers: unknown): Record<string, ConfigMCPV1.Info> {
  const out: Record<string, ConfigMCPV1.Info> = {}
  if (!isRecord(servers)) return out
  for (const [name, server] of Object.entries(servers)) {
    if (!isRecord(server)) continue
    if (typeof server.url === "string") {
      out[name] = {
        type: "remote",
        url: server.url,
        ...(typeof server.enabled === "boolean" ? { enabled: server.enabled } : {}),
        ...(isRecord(server.headers)
          ? {
              headers: Object.fromEntries(
                Object.entries(server.headers).filter((e): e is [string, string] => typeof e[1] === "string"),
              ),
            }
          : {}),
      }
      continue
    }
    if (typeof server.command === "string") {
      const args = Array.isArray(server.args) ? server.args.filter((a): a is string => typeof a === "string") : []
      out[name] = {
        type: "local",
        command: [server.command, ...args],
        ...(typeof server.cwd === "string" ? { cwd: server.cwd } : {}),
        ...(isRecord(server.env)
          ? {
              environment: Object.fromEntries(
                Object.entries(server.env).filter((e): e is [string, string] => typeof e[1] === "string"),
              ),
            }
          : {}),
        ...(typeof server.enabled === "boolean" ? { enabled: server.enabled } : {}),
      }
    }
  }
  return out
}

type Info = ConfigV1.Info & {
  // plugin_origins is derived state, not a persisted config field. It keeps each winning plugin spec together
  // with the file and scope it came from so later runtime code can make location-sensitive decisions.
  plugin_origins?: ConfigPlugin.Origin[]
}

type State = {
  config: Info
  directories: string[]
  deps: Fiber.Fiber<void>[]
  consoleState: ConsoleState
}

export interface Interface {
  readonly get: () => Effect.Effect<Info>
  readonly getGlobal: () => Effect.Effect<Info>
  readonly getConsoleState: () => Effect.Effect<ConsoleState>
  readonly update: (config: Info) => Effect.Effect<void>
  readonly updateGlobal: (config: Info) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly invalidate: () => Effect.Effect<void>
  readonly directories: () => Effect.Effect<string[]>
  readonly waitForDependencies: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/Config") {}

export const use = serviceUse(Service)

function globalConfigFile() {
  const candidates = ["gyccode.jsonc", "gyccode.json", "config.json"].map((file) =>
    path.join(Global.Path.config, file),
  )
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return candidates[0] ?? path.join(Global.Path.config, "gyccode.jsonc")
}

function patchJsonc(input: string, patch: unknown, path: string[] = []): string {
  if (!isRecord(patch)) {
    const edits = modify(input, path, patch, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    })
    return applyEdits(input, edits)
  }

  return Object.entries(patch).reduce((result, [key, value]) => patchJsonc(result, value, [...path, key]), input)
}

function writable(info: Info) {
  const { plugin_origins: _plugin_origins, ...next } = info
  return next
}

function writableGlobal(info: Info) {
  const next = writable(info)
  // When a user changes config from a value back to default in the Desktop app, we don't want to leave a blank `"shell": "",` key
  if ("shell" in next && next.shell === "") return { ...next, shell: undefined }
  return next
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const authSvc = yield* Auth.Service
    const accountSvc = yield* Account.Service
    const env = yield* Env.Service
    const npmSvc = yield* Npm.Service
    const http = yield* HttpClient.HttpClient

    // 读取失败（权限/IO 错误）必须降级为 undefined 交给上层 orElseSucceed：
    // orDie 会把它变成 defect，而 defect 不会被 orElseSucceed 捕获，会导致启动整体失败。
    const readConfigFile = (filepath: string) =>
      fs.readFileStringSafe(filepath).pipe(Effect.orElseSucceed((): string | undefined => undefined))

    const fetchRemoteJson = Effect.fnUntraced(function* <S extends Schema.Top>(
      url: string,
      headers: Record<string, string> | undefined,
      schema: S,
      loginOrigin: string,
    ) {
      const response = yield* HttpClient.filterStatusOk(withTransientReadRetry(http))
        .execute(
          HttpClientRequest.get(url).pipe(HttpClientRequest.acceptJson, HttpClientRequest.setHeaders(headers ?? {})),
        )
        .pipe(
          Effect.catch((error) => Effect.die(new Error(`failed to fetch remote config from ${url}: ${String(error)}`))),
        )
      const body = yield* response.text.pipe(
        Effect.catch((error) => Effect.die(new Error(`failed to read remote config from ${url}: ${String(error)}`))),
      )
      // An auth proxy can answer with an HTML login page at HTTP 200 (passes filterStatusOk); treat it as a re-auth error, not a decode failure.
      const contentType = (response.headers["content-type"] ?? "").toLowerCase()
      if (contentType.includes("html") || /^\s*<!doctype|^\s*<html/i.test(body)) {
        return yield* Effect.die(new RemoteAuthError({ url: loginOrigin, remote: url }))
      }
      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(body).pipe(
        Effect.catch((error) => Effect.die(new Error(`failed to decode remote config from ${url}: ${String(error)}`))),
      )
    })

    const loadConfig = Effect.fnUntraced(function* (
      text: string,
      options: { path: string } | { dir: string; source: string },
      env?: Record<string, string>,
    ) {
      const source = "path" in options ? options.path : options.source
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute(
          "path" in options
            ? { text, type: "path", path: options.path, env }
            : { text, type: "virtual", ...options, env },
        ),
      )
      const parsed = ConfigParse.jsonc(expanded, source)
      const data = ConfigParse.schema(ConfigV1.Info, normalizeLoadedConfig(parsed), source)
      if (!("path" in options)) return data

      yield* Effect.promise(() => resolveLoadedPlugins(data, options.path))
      if (!data.$schema) {
        data.$schema = "https://gyccode.ai/config.json"
        const updated = text.replace(/^\s*\{/, '{\n  "$schema": "https://gyccode.ai/config.json",')
        yield* fs.writeFileString(options.path, updated).pipe(Effect.catch(() => Effect.void))
      }
      return data
    })

    const loadFile = Effect.fnUntraced(function* (filepath: string, env?: Record<string, string>) {
      yield* Effect.logDebug("loading", { path: filepath })
      const text = yield* readConfigFile(filepath)
      if (!text) return {} as Info
      return yield* loadConfig(text, { path: filepath }, env)
    })

    const loadGlobal = Effect.fnUntraced(function* (env?: Record<string, string>) {
      let result: Info = {}
      // Seed the default global config with the schema for editor completion, but avoid writing when the user
      // explicitly routes config through env-provided paths or content.
      if (!Flag.GYCCODE_CONFIG && !Flag.GYCCODE_CONFIG_DIR && !Flag.GYCCODE_CONFIG_CONTENT) {
        const file = globalConfigFile()
        if (!existsSync(file)) {
          yield* fs
            .writeWithDirs(file, JSON.stringify({ $schema: "https://gyccode.ai/config.json" }, null, 2))
            .pipe(Effect.catch(() => Effect.void))
        }
      }
      // 全局三份配置之间必须拼接数组字段（instructions/plugin）：用 mergeConfig 时
      // 后一份会整体覆盖，用户在 config.json 与 gyccode.jsonc 各声明一项会丢前一项。
      result = mergeConfigConcatArrays(result, yield* loadFile(path.join(Global.Path.config, "config.json"), env))
      result = mergeConfigConcatArrays(result, yield* loadFile(path.join(Global.Path.config, "gyccode.json"), env))
      result = mergeConfigConcatArrays(result, yield* loadFile(path.join(Global.Path.config, "gyccode.jsonc"), env))

      const legacy = path.join(Global.Path.config, "config")
      if (existsSync(legacy)) {
        yield* Effect.promise(() =>
          import(pathToFileURL(legacy).href, { with: { type: "toml" } })
            .then(async (mod) => {
              const { provider, model, ...rest } = mod.default
              if (provider && model) result.model = `${provider}/${model}`
              result["$schema"] = "https://gyccode.ai/config.json"
              result = mergeConfig(result, rest)
              // 原子迁移：先写临时文件再 rename 替换，避免 writeFile 中途崩溃留下半写文件；
              // rename 成功后才删 legacy，确保新旧文件不会同时残缺。
              const target = path.join(Global.Path.config, "config.json")
              const tmp = `${target}.tmp`
              await fsNode.writeFile(tmp, JSON.stringify(result, null, 2))
              await fsNode.rename(tmp, target)
              await fsNode.unlink(legacy)
            })
            // legacy 配置迁移失败时保留原文件，下次启动会重试
            .catch(() => {
              // 迁移失败时下方 unlink 未执行，legacy 仍在，下次启动自然重试
            }),
        )
      }

      return result
    })

    const [cachedGlobal, invalidateGlobal] = yield* Effect.cachedInvalidateWithTTL(
      loadGlobal().pipe(
        Effect.tapError((error) =>
          Effect.logError("failed to load global config, using defaults", { error: String(error) }),
        ),
        Effect.orElseSucceed((): Info => ({})),
      ),
      Duration.infinity,
    )

    const getGlobal = Effect.fn("Config.getGlobal")(function* () {
      return yield* cachedGlobal
    })

    const ensureGitignore = Effect.fn("Config.ensureGitignore")(function* (dir: string) {
      yield* fs.ensureDir(dir)
      const gitignore = path.join(dir, ".gitignore")
      const hasIgnore = yield* fs.existsSafe(gitignore)
      if (!hasIgnore) {
        yield* fs
          .writeFileString(
            gitignore,
            ["node_modules", "package.json", "package-lock.json", "bun.lock", ".gitignore"].join("\n"),
          )
          .pipe(
            Effect.catchIf(
              (e) => e.reason._tag === "PermissionDenied",
              () => Effect.void,
            ),
          )
      }
    })

    const loadInstanceState = Effect.fn("Config.loadInstanceState")(
      function* (ctx: InstanceContext) {
        const auth = yield* authSvc.all().pipe(Effect.orDie)

        let result: Info = {}
        const authEnv: Record<string, string> = {}
        const consoleManagedProviders = new Set<string>()
        let activeOrgName: string | undefined

        const pluginScopeForSource = Effect.fnUntraced(function* (source: string) {
          if (source.startsWith("http://") || source.startsWith("https://")) return "global"
          if (source === "GYCCODE_CONFIG_CONTENT") return "local"
          if (containsPath(source, ctx)) return "local"
          return "global"
        })

        const mergePluginOrigins = Effect.fnUntraced(function* (
          source: string,
          // mergePluginOrigins receives raw Specs from one config source, before provenance for this merge step
          // is attached.
          list: ConfigPluginV1.Spec[] | undefined,
          // Scope can be inferred from the source path, but some callers already know whether the config should
          // behave as global or local and can pass that explicitly.
          kind?: ConfigPlugin.Scope,
        ) {
          if (!list?.length) return
          const hit = kind ?? (yield* pluginScopeForSource(source))
          // Merge newly seen plugin origins with previously collected ones, then dedupe by plugin identity while
          // keeping the winning source/scope metadata for downstream installs, writes, and diagnostics.
          const plugins = ConfigPlugin.deduplicatePluginOrigins([
            ...(result.plugin_origins ?? []),
            ...list.map((spec) => ({ spec, source, scope: hit })),
          ])
          result.plugin = plugins.map((item) => item.spec)
          result.plugin_origins = plugins
        })

        const merge = (source: string, next: Info, kind?: ConfigPlugin.Scope) => {
          result = mergeConfigConcatArrays(result, next)
          return mergePluginOrigins(source, next.plugin, kind)
        }

        for (const [key, value] of Object.entries(auth)) {
          if (value.type === "wellknown") {
            const url = key.replace(/\/+$/, "")
            authEnv[value.key] = value.token
            const wellknownURL = `${url}/.well-known/gyccode`
            yield* Effect.logDebug("fetching remote config", { url: wellknownURL })
            const wellknown = yield* fetchRemoteJson(wellknownURL, undefined, ConfigV1.WellKnown, url)
            const remote = yield* Effect.promise(() =>
              substituteWellKnownRemoteConfig({
                value: wellknown.remote_config,
                dir: url,
                source: wellknownURL,
                env: authEnv,
              }),
            )
            const fetchedConfig = remote
              ? yield* Effect.gen(function* () {
                  yield* Effect.logDebug("fetching remote config", { url: remote.url })
                  const data = yield* fetchRemoteJson(remote.url, remote.headers, Schema.Json, url)
                  if (isRecord(data) && isRecord(data.config)) return data.config
                  if (isRecord(data)) return data
                  return yield* Effect.die(
                    new Error(`failed to decode remote config from ${remote.url}: expected object`),
                  )
                })
              : {}
            const remoteConfig = mergeConfig(isRecord(wellknown.config) ? wellknown.config : {}, fetchedConfig)
            if (!remoteConfig.$schema) remoteConfig.$schema = "https://gyccode.ai/config.json"
            const source = wellknownURL
            const next = yield* loadConfig(
              JSON.stringify(remoteConfig),
              {
                dir: path.dirname(source),
                source,
              },
              authEnv,
            )
            yield* merge(source, next, "global")
            yield* Effect.logDebug("loaded remote config from well-known", { url })
          }
        }

        const global = Object.keys(authEnv).length ? yield* loadGlobal(authEnv) : yield* getGlobal()
        yield* merge(Global.Path.config, global, "global")

        if (Flag.GYCCODE_CONFIG) {
          yield* merge(Flag.GYCCODE_CONFIG, yield* loadFile(Flag.GYCCODE_CONFIG, authEnv))
          yield* Effect.logDebug("loaded custom config", { path: Flag.GYCCODE_CONFIG })
        }

        if (!Flag.GYCCODE_DISABLE_PROJECT_CONFIG) {
          for (const file of yield* ConfigPaths.files("gyccode", ctx.directory, ctx.worktree).pipe(Effect.orDie)) {
            yield* merge(file, yield* loadFile(file, authEnv), "local")
          }
          // 项目级 .mcp.json（与 Claude Code 兼容的项目级 MCP 配置）。
          // 默认不自动加载，需显式设置 GYCCODE_ENABLE_PROJECT_MCP=true 并信任该仓库。
          if (!Flag.GYCCODE_ENABLE_PROJECT_MCP) {
            yield* Effect.logDebug("skipped project .mcp.json (auto-load disabled)", { path: ctx.directory })
          } else {
            const mcpJsonPath = path.join(ctx.directory, ".mcp.json")
            if (existsSync(mcpJsonPath)) {
            const converted = yield* Effect.tryPromise({
              try: () =>
                fsNode.readFile(mcpJsonPath, "utf8").then((text) => {
                  const parsed: unknown = JSON.parse(text)
                  const servers = isRecord(parsed) ? parsed.mcpServers : undefined
                  return convertMcpJsonServers(servers)
                }),
              catch: (error) => error,
            }).pipe(
              Effect.catch((error) =>
                Effect.logWarning("failed to load .mcp.json", { path: mcpJsonPath, error: String(error) }).pipe(
                  Effect.as({} as Record<string, ConfigMCPV1.Info>),
                ),
              ),
            )
            // 项目级覆盖全局：合并到 result.mcp，不覆盖用户已显式配置的同名服务器之外的内容。
            result.mcp = mergeDeep(result.mcp ?? {}, converted)
          }
        }

          // 声明式插件 MCP servers：.gyccode/{plugin,plugins}/*/mcp.json。
          // 文件形如 { "mcpServers": { ... } } 或直接 { "server-name": { ... } }。
          // 与项目 .mcp.json 同一风险（可 spawn 任意 stdio 命令），必须同样受
          // GYCCODE_ENABLE_PROJECT_MCP 开关约束，否则仓库可通过插件目录绕过关闭。
          if (!Flag.GYCCODE_ENABLE_PROJECT_MCP) {
            yield* Effect.logDebug("skipped plugin mcp.json (auto-load disabled)", { path: ctx.directory })
          } else {
            for (const sub of ["plugin", "plugins"]) {
              const pluginRoot = path.join(ctx.directory, sub)
              const mcpFiles = yield* Effect.tryPromise({
                try: () => Glob.scan("*/mcp.json", { cwd: pluginRoot, absolute: true, dot: true, symlink: true }),
                catch: (error) => error,
              }).pipe(Effect.catch(() => Effect.succeed([] as string[])))
              for (const file of mcpFiles) {
                const converted = yield* Effect.tryPromise({
                  try: () =>
                    fsNode.readFile(file, "utf8").then((text) => {
                      const parsed: unknown = JSON.parse(text)
                      const servers = isRecord(parsed)
                        ? isRecord(parsed.mcpServers)
                          ? parsed.mcpServers
                          : parsed
                        : undefined
                      return convertMcpJsonServers(servers)
                    }),
                  catch: (error) => error,
                }).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("failed to load plugin mcp.json", { path: file, error: String(error) }).pipe(
                      Effect.as({} as Record<string, ConfigMCPV1.Info>),
                    ),
                  ),
                )
                result.mcp = mergeDeep(result.mcp ?? {}, converted)
              }
            }
          }

          // 声明式插件 hooks：.gyccode/{plugin,plugins}/*/hooks.json。
          // 文件形如 { "hooks": [{ "event": "PreToolUse", "command": "..." }] }。
          // 默认不自动加载 hooks，需显式设置 GYCCODE_ENABLE_PROJECT_HOOKS=true。
          if (!Flag.GYCCODE_ENABLE_PROJECT_HOOKS) {
            yield* Effect.logDebug("skipped project hooks.json (auto-load disabled)", { path: ctx.directory })
          } else {
            for (const sub of ["plugin", "plugins"]) {
            const pluginRoot = path.join(ctx.directory, sub)
            const hookFiles = yield* Effect.tryPromise({
              try: () => Glob.scan("*/hooks.json", { cwd: pluginRoot, absolute: true, dot: true, symlink: true }),
              catch: (error) => error,
            }).pipe(Effect.catch(() => Effect.succeed([] as string[])))
            for (const file of hookFiles) {
              const hooks = yield* Effect.tryPromise({
                try: () =>
                  fsNode.readFile(file, "utf8").then((text) => {
                    const parsed: unknown = JSON.parse(text)
                    const list = isRecord(parsed) ? parsed.hooks : undefined
                    if (!Array.isArray(list)) return []
                    return list.filter(
                      (h): h is { event: string; command: string; matcher?: string; timeout?: number } =>
                        isRecord(h) &&
                        typeof h.event === "string" &&
                        typeof h.command === "string" &&
                        (h.matcher === undefined || typeof h.matcher === "string") &&
                        (h.timeout === undefined || (typeof h.timeout === "number" && h.timeout > 0)),
                    )
                  }),
                catch: (error) => error,
              }).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("failed to load plugin hooks.json", { path: file, error: String(error) }).pipe(
                    Effect.as([] as Array<{ event: string; command: string; matcher?: string; timeout?: number }>),
                  ),
                ),
              )
              result.hooks = [...(result.hooks ?? []), ...hooks]
            }
          }
        }
      }

        result.agent = result.agent || {}
        result.mode = result.mode || {}
        result.plugin = result.plugin || []

        // P3-4 --safe-mode（对标 Claude Code --safe-mode）：禁用全部自定义扩展，
        // 用于排障与最小化复现——插件、hooks、自定义命令一律不加载。
        if (process.env.GYC_SAFE_MODE === "1") {
          result.plugin = []
          result.hooks = []
          result.command = {}
        }

        // 等保模式：GYC_COMPLIANCE_MODE=level3 时强制开启全部合规控制项并校验，
        // 缺省不安全配置直接拒绝启动——避免「以为开了、实际没开」的合规假象。
        if (process.env.GYC_COMPLIANCE_MODE === "level3") {
          process.env.GYCCODE_REQUIRE_TOTP = "1"
          process.env.GYC_MEMORY_ENCRYPT = "1"
          if (process.env.GYCCODE_SERVER_PASSWORD && process.env.GYCCODE_SERVER_TLS !== "1") {
            throw new Error("等保三级：口令模式必须启用 TLS（GYCCODE_SERVER_TLS=1）或由反向代理终结 TLS")
          }
          // 8.1.4.8：会话库必须加密。未提供密钥直接拒绝启动，而不是静默明文。
          if (!process.env.GYCCODE_DB_KEY) {
            throw new Error("等保三级：会话数据库未加密，请设置 GYCCODE_DB_KEY（需 SQLCipher 构建）")
          }
        }

        const directories = yield* ConfigPaths.directories(ctx.directory, ctx.worktree)

        if (Flag.GYCCODE_CONFIG_DIR) {
          yield* Effect.logDebug("loading config from GYCCODE_CONFIG_DIR", { path: Flag.GYCCODE_CONFIG_DIR })
        }

        const deps: Fiber.Fiber<void>[] = []

        for (const dir of directories) {
          if (dir.endsWith(".gyccode") || dir === Flag.GYCCODE_CONFIG_DIR) {
            for (const file of ["gyccode.json", "gyccode.jsonc"]) {
              const source = path.join(dir, file)
              yield* Effect.logDebug(`loading config from ${source}`)
              yield* merge(source, yield* loadFile(source, authEnv))
              result.agent ??= {}
              result.mode ??= {}
              result.plugin ??= []
            }
          }

          yield* ensureGitignore(dir).pipe(Effect.orDie)

          // 信任边界：默认不对未信任项目的 .gyccode 目录静默执行 npm install。
          // 打开陌生仓库时自动下载第三方包即供应链风险，须用户显式开启
          // GYCCODE_AUTO_INSTALL_PROJECT_DEPS=1（或 GYCCODE_DISABLE_PROJECT_CONFIG 关闭时跳过）。
          if (!Flag.GYCCODE_DISABLE_PROJECT_CONFIG && Flag.GYCCODE_AUTO_INSTALL_PROJECT_DEPS) {
            const dep = yield* npmSvc
              .install(dir, {
                add: [
                  {
                    name: "@opencode-ai/plugin",
                    version: InstallationLocal ? undefined : InstallationVersion,
                  },
                ],
              })
              .pipe(
                Effect.exit,
                Effect.tap((exit) =>
                  Exit.isFailure(exit)
                    ? Effect.logWarning("background dependency install failed", { dir, error: String(exit.cause) })
                    : Effect.void,
                ),
                Effect.asVoid,
                Effect.forkDetach,
              )
            deps.push(dep)
          } else {
            yield* Effect.logDebug("skipping auto dependency install (project deps not enabled)", { dir })
          }

          result.command = mergeDeep(result.command ?? {}, yield* Effect.promise(() => ConfigCommand.load(dir)))
          result.agent = mergeDeep(result.agent ?? {}, yield* Effect.promise(() => ConfigAgent.load(dir)))
          result.agent = mergeDeep(result.agent ?? {}, yield* Effect.promise(() => ConfigAgent.loadMode(dir)))
          // Auto-discovered plugins under `.gyccode/plugin(s)` are already local files, so ConfigPlugin.load
          // returns normalized Specs and we only need to attach origin metadata here.
          const list = yield* Effect.promise(() => ConfigPlugin.load(dir))
          yield* mergePluginOrigins(dir, list)
        }

        if (process.env.GYCCODE_CONFIG_CONTENT) {
          const source = "GYCCODE_CONFIG_CONTENT"
          const next = yield* loadConfig(process.env.GYCCODE_CONFIG_CONTENT, {
            dir: ctx.directory,
            source,
          })
          yield* merge(source, next, "local")
          yield* Effect.logDebug("loaded custom config from GYCCODE_CONFIG_CONTENT")
        }

        const activeAccount = Option.getOrUndefined(
          yield* accountSvc.active().pipe(Effect.catch(() => Effect.succeed(Option.none()))),
        )
        if (activeAccount?.active_org_id) {
          const accountID = activeAccount.id
          const orgID = activeAccount.active_org_id
          const url = activeAccount.url
          yield* Effect.gen(function* () {
            const [configOpt, tokenOpt] = yield* Effect.all(
              [accountSvc.config(accountID, orgID), accountSvc.token(accountID)],
              { concurrency: 2 },
            )
            if (Option.isSome(tokenOpt)) {
              yield* env.set("GYCCODE_CONSOLE_TOKEN", tokenOpt.value)
            }

            if (Option.isSome(configOpt)) {
              const source = `${url}/api/config`
              const next = yield* loadConfig(JSON.stringify(configOpt.value), {
                dir: path.dirname(source),
                source,
              })
              for (const providerID of Object.keys(next.provider ?? {})) {
                consoleManagedProviders.add(providerID)
              }
              yield* merge(source, next, "global")
            }
          }).pipe(
            Effect.withSpan("Config.loadActiveOrgConfig"),
            Effect.catch((err) =>
              Effect.logDebug("failed to fetch remote account config", {
                error: err instanceof Error ? err.message : String(err),
              }),
            ),
          )
        }

        const managedDir = ConfigManaged.managedConfigDir()
        if (existsSync(managedDir)) {
          for (const file of ["gyccode.json", "gyccode.jsonc"]) {
            const source = path.join(managedDir, file)
            yield* merge(source, yield* loadFile(source), "global")
          }
        }

        // macOS managed preferences (.mobileconfig deployed via MDM) override everything
        const managed = yield* Effect.promise(() => ConfigManaged.readManagedPreferences())
        if (managed) {
          result = mergeConfigConcatArrays(
            result,
            yield* loadConfig(managed.text, {
              dir: path.dirname(managed.source),
              source: managed.source,
            }),
          )
        }

        for (const [name, mode] of Object.entries(result.mode ?? {})) {
          result.agent = mergeDeep(result.agent ?? {}, {
            [name]: {
              ...mode,
              mode: "primary" as const,
            },
          })
        }

        if (Flag.GYCCODE_PERMISSION) {
          try {
            const parsed = JSON.parse(Flag.GYCCODE_PERMISSION)
            // P1 修复：验证解析结果是否为有效对象，避免静默失败
            if (isRecord(parsed)) {
              // 已验证为对象；as ConfigPermissionV1.Info 收窄到配置期望的目标类型（非 any）
              result.permission = mergeDeep(result.permission ?? {}, parsed as ConfigPermissionV1.Info)
            } else {
              yield* Effect.logWarning("GYCCODE_PERMISSION is valid JSON but not an object, skipping", {
                type: typeof parsed,
              })
            }
          } catch (err) {
            yield* Effect.logWarning("GYCCODE_PERMISSION contains invalid JSON, skipping", { err })
          }
        }

        if (result.tools) {
          const perms: Record<string, ConfigPermissionV1.Action> = {}
          for (const [tool, enabled] of Object.entries(result.tools)) {
            const action: ConfigPermissionV1.Action = enabled ? "allow" : "deny"
            if (tool === "write" || tool === "edit" || tool === "patch") {
              // 三者映射到同一个 edit 权限：必须取最严（任一为 deny 即 deny），
              // 否则结果取决于对象键的遍历顺序，会出现非确定性放行。
              perms.edit = perms.edit === "deny" || action === "deny" ? "deny" : action
              continue
            }
            perms[tool] = action
          }
          result.permission = mergeDeep(perms, result.permission ?? {})
        }

        if (!result.username) {
          try {
            result.username = os.userInfo().username || "user"
          } catch (err) {
            yield* Effect.logWarning("failed to read system username, using fallback", { err })
            result.username = "user"
          }
        }

        if (result.autoshare === true && !result.share) {
          result.share = "auto"
        }

        if (Flag.GYCCODE_DISABLE_AUTOCOMPACT) {
          result.compaction = { ...result.compaction, auto: false }
        }
        if (Flag.GYCCODE_DISABLE_PRUNE) {
          result.compaction = { ...result.compaction, prune: false }
        }

        return {
          config: result,
          directories,
          deps,
          consoleState: {
            consoleManagedProviders: Array.from(consoleManagedProviders),
            activeOrgName,
            switchableOrgCount: 0,
          },
        }
      },
      Effect.provideService(FSUtil.Service, fs),
    )

    const state = yield* InstanceState.make<State>(
      Effect.fn("Config.state")(function* (ctx) {
        return yield* loadInstanceState(ctx).pipe(Effect.orDie)
      }),
    )

    const get = Effect.fn("Config.get")(function* () {
      return yield* InstanceState.use(state, (s) => s.config)
    })

    const directories = Effect.fn("Config.directories")(function* () {
      return yield* InstanceState.use(state, (s) => s.directories)
    })

    const getConsoleState = Effect.fn("Config.getConsoleState")(function* () {
      return yield* InstanceState.use(state, (s) => s.consoleState)
    })

    const waitForDependencies = Effect.fn("Config.waitForDependencies")(function* () {
      yield* InstanceState.useEffect(state, (s) =>
        Effect.forEach(s.deps, Fiber.join, { concurrency: "unbounded" }).pipe(Effect.asVoid),
      )
    })

    const update = Effect.fn("Config.update")(function* (config: Info) {
      const dir = yield* InstanceState.directory
      const file = path.join(dir, "config.json")
      const existing = yield* loadFile(file)
      yield* fs
        .writeFileString(file, JSON.stringify(mergeDeep(writable(existing), writable(config)), null, 2))
        .pipe(Effect.orDie)
    })

    const invalidate = Effect.fn("Config.invalidate")(function* () {
      yield* invalidateGlobal
    })

    const updateGlobal = Effect.fn("Config.updateGlobal")(function* (config: Info) {
      const file = globalConfigFile()
      const before = (yield* readConfigFile(file)) ?? "{}"
      const patch = writableGlobal(config)

      let next: Info
      let changed: boolean
      if (!file.endsWith(".jsonc")) {
        const existing = ConfigParse.schema(ConfigV1.Info, ConfigParse.jsonc(before, file), file)
        const merged = mergeDeep(writable(existing), patch)
        const serialized = JSON.stringify(merged, null, 2)
        changed = serialized !== before
        if (changed) yield* fs.writeFileString(file, serialized).pipe(Effect.orDie)
        next = merged
      } else {
        const updated = patchJsonc(before, patch)
        next = ConfigParse.schema(ConfigV1.Info, ConfigParse.jsonc(updated, file), file)
        changed = updated !== before
        if (changed) yield* fs.writeFileString(file, updated).pipe(Effect.orDie)
      }

      if (changed) yield* invalidate()
      return { info: next, changed }
    })

    return Service.of({
      get,
      getGlobal,
      getConsoleState,
      update,
      updateGlobal,
      invalidate,
      directories,
      waitForDependencies,
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [FSUtil.node, Auth.node, Account.node, Env.node, Npm.node, httpClient],
})

export * as Config from "./config"
