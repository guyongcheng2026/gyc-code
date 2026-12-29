import { Config as EffectConfig, Context, Effect, Layer, Stream } from "effect"

import { HttpApiBuilder, OpenApi } from "effect/unstable/httpapi"
import { HttpClient, HttpMiddleware, HttpRouter, HttpServer, HttpServerResponse } from "effect/unstable/http"
import * as Socket from "effect/unstable/socket/Socket"
import { FSUtil } from "@gyccode/core/fs-util"
import * as Observability from "@gyccode/core/observability"
import { dispatchErrorAudit } from "@core/observability/error-audit"
import { Account } from "@/account/account"
import { Agent } from "@/agent/agent"
import { Auth } from "@/auth"
import { Usage } from "@/billing/usage"
import { BackgroundJob } from "@/background/job"
import { Command } from "@/command"
import { Config } from "@/config/config"
import { Workspace } from "@/control-plane/workspace"
import { Env } from "@/env"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Format } from "@/format"
import { Git } from "@/git"
import { Installation } from "@/installation"
import { LSP } from "@/lsp/lsp"
import { MCP } from "@/mcp"
import { McpAuth } from "@/mcp/auth"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { PluginPtyEnvironment } from "@/plugin/pty-environment"
import { InstanceStore } from "@/project/instance-store"
import { Project } from "@/project/project"
import { Vcs } from "@/project/vcs"
import { ProviderAuth } from "@/provider/auth"
import { Provider } from "@/provider/provider"
import { Question } from "@/question"
import { SessionCompaction } from "@/session/compaction"
import { Instruction } from "@/session/instruction"
import { LLM } from "@/session/llm"
import { SessionProcessor } from "@/session/processor"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { SessionRunState } from "@/session/run-state"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { Todo } from "@/session/todo"
import { SessionShare } from "@/share/session"
import { Skill } from "@/skill"
import { Discovery } from "@/skill/discovery"
import { Snapshot } from "@/snapshot"
import { Storage } from "@/storage/storage"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { Worktree } from "@/worktree"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { MoveSession } from "@gyccode/core/control-plane/move-session"
import { Database } from "@gyccode/core/database/database"
import { AttachmentStore } from "@gyccode/core/attachment-store"
import { ToolOutputStore } from "@gyccode/core/tool-output-store"
import { AppNodeBuilderV1 } from "@/effect/app-node-builder-v1"
import { LayerNode } from "@gyccode/core/effect/layer-node"
import { httpClient } from "@gyccode/core/effect/app-node-platform"
import { EventV2 } from "@gyccode/core/event"
import { ModelsDev } from "@gyccode/core/models-dev"
import { Npm } from "@gyccode/core/npm"
import { PermissionSaved } from "@gyccode/core/permission/saved"
import { ProjectV2 } from "@gyccode/core/project"
import { ProjectCopy } from "@gyccode/core/project/copy"
import { PtyTicket } from "@gyccode/core/pty/ticket"
import { Ripgrep } from "@gyccode/core/ripgrep"
import { SessionProjector } from "@gyccode/core/session/projector"
import { SessionV2 } from "@gyccode/core/session"
import { WorkflowV2 } from "@gyccode/core/workflow"
import { SessionExecution } from "@gyccode/core/session/execution"
import * as SessionExecutionLocal from "@gyccode/core/session/execution/local"
import { lazy } from "@/util/lazy"
import { CorsConfig, isAllowedCorsOrigin, type CorsOptions } from "@/server/shared/cors"
import { serveUIEffect } from "@/server/shared/ui"
import { ServerAuth } from "@/server/auth"
import { InstanceHttpApi, RootHttpApi } from "./api"
import { Api } from "@/server/shared/api"
import { PublicApi } from "./public"
import {
  authorizationLayer,
  authorizationRouterMiddleware,
  ptyConnectAuthorizationLayer,
  serverAuthorizationLayer,
} from "./middleware/authorization"
import { EventApi } from "./groups/event"
import { PtyConnectApi } from "./groups/pty"
import { eventHandlers } from "./handlers/event"
import { configHandlers } from "./handlers/config"
import { controlHandlers } from "./handlers/control"
import { controlPlaneHandlers } from "./handlers/control-plane"
import { experimentalHandlers } from "./handlers/experimental"
import { fileHandlers } from "./handlers/file"
import { globalHandlers } from "./handlers/global"
import { instanceHandlers } from "./handlers/instance"
import { mcpHandlers } from "./handlers/mcp"
import { permissionHandlers } from "./handlers/permission"
import { projectHandlers } from "./handlers/project"
import { projectCopyHandlers } from "./handlers/project-copy"
import { providerHandlers } from "./handlers/provider"
import { ptyConnectHandlers, ptyHandlers } from "./handlers/pty"
import { questionHandlers } from "./handlers/question"
import { sessionHandlers } from "./handlers/session"
import { syncHandlers } from "./handlers/sync"
import { tuiHandlers } from "./handlers/tui"
import { handlers } from "@/server/shared/handlers"
import { buildLocationServiceMap, LocationServiceMap } from "@gyccode/core/location-services"
import { layer as locationLayer } from "@/server/shared/location"
import { sessionLocationLayer } from "@/server/shared/middleware/session-location"
import { rateLimitLayer } from "@/server/shared/middleware/rate-limit"
import { PtyEnvironment } from "@/server/shared/pty-environment"
import { schemaErrorLayer as v2SchemaErrorLayer } from "@/server/shared/middleware/schema-error"
import { workspaceHandlers } from "./handlers/workspace"
import { instanceContextLayer } from "./middleware/instance-context"
import { workspaceRoutingLayer } from "./middleware/workspace-routing"
import { disposeMiddleware } from "./lifecycle"
import { memoMap } from "@gyccode/core/effect/memo-map"
import { compressionLayer } from "./middleware/compression"
import { corsVaryFix } from "./middleware/cors-vary"
import { hostGuard } from "./middleware/host-guard"
import { errorLayer } from "./middleware/error"
import { fenceLayer } from "./middleware/fence"
import { schemaErrorLayer } from "./middleware/schema-error"

export const context = Context.makeUnsafe<unknown>(new Map())

const cors = (corsOptions?: CorsOptions) =>
  HttpRouter.middleware(
    HttpMiddleware.cors({
      allowedOrigins: (origin) => isAllowedCorsOrigin(origin, corsOptions),
      maxAge: 86_400,
    }),
    { global: true },
  )

// Route tree:
// - rootApiRoutes: typed /global/* and control routes; auth is declared by RootHttpApi.
// - eventApiRoutes: typed SSE route with instance routing context and its existing API contract.
// - ptyConnectApiRoutes: typed WebSocket upgrade route with ticket-aware auth.
// - instanceApiRoutes: remaining typed instance routes.
// - uiRoute: raw catch-all fallback; auth is router middleware so public static assets can bypass it.
const authOnlyRouterLayer = authorizationRouterMiddleware.layer.pipe(Layer.provide(ServerAuth.Config.layer))
const httpApiAuthLayer = authorizationLayer.pipe(Layer.provide(ServerAuth.Config.layer))
const ptyConnectHttpApiAuthLayer = ptyConnectAuthorizationLayer.pipe(Layer.provide(ServerAuth.Config.layer))
const serverHttpApiAuthLayer = serverAuthorizationLayer.pipe(Layer.provide(ServerAuth.Config.layer))
// 未配置口令时拒绝非回环 Host（DNS rebinding 防线），见 middleware/host-guard.ts
const hostGuardLive = hostGuard
const workspaceRoutingLive = workspaceRoutingLayer.pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
const rootApiRoutes = HttpApiBuilder.layer(RootHttpApi).pipe(
  Layer.provide([controlHandlers, controlPlaneHandlers, globalHandlers]),
  Layer.provide(schemaErrorLayer),
  Layer.provide(httpApiAuthLayer),
)
const eventApiRoutes = HttpApiBuilder.layer(EventApi).pipe(
  Layer.provide(eventHandlers),
  Layer.provide([httpApiAuthLayer, workspaceRoutingLive, instanceContextLayer, rateLimitLayer]),
)
const ptyConnectApiRoutes = HttpApiBuilder.layer(PtyConnectApi).pipe(
  Layer.provide(ptyConnectHandlers),
  Layer.provide([ptyConnectHttpApiAuthLayer, workspaceRoutingLive, instanceContextLayer]),
)
const instanceApiRoutes = HttpApiBuilder.layer(InstanceHttpApi).pipe(
  Layer.provide([
    configHandlers,
    experimentalHandlers,
    fileHandlers,
    instanceHandlers,
    mcpHandlers,
    projectHandlers,
    projectCopyHandlers,
    ptyHandlers,
    questionHandlers,
    permissionHandlers,
    providerHandlers,
    sessionHandlers,
    syncHandlers,
    tuiHandlers,
    workspaceHandlers,
  ]),
)

const instanceRoutes = instanceApiRoutes.pipe(
  Layer.provide([httpApiAuthLayer, workspaceRoutingLive, instanceContextLayer, schemaErrorLayer]),
)
const serverRoutes = HttpApiBuilder.layer(Api).pipe(
  Layer.provide(handlers),
  Layer.provide(PluginPtyEnvironment.layer),
  Layer.provide([serverHttpApiAuthLayer, v2SchemaErrorLayer, rateLimitLayer]),
)

// `OpenApi.fromApi` is non-trivial; defer until /doc is actually hit so
// processes that never serve it (CLI, scripts) don't pay at module load.
// `HttpServerResponse.jsonUnsafe` runs JSON.stringify eagerly, so caching
// the response also caches the serialized body — every /doc request reuses
// the same Uint8Array instead of re-stringifying the spec.
const docResponse = lazy(() => HttpServerResponse.jsonUnsafe(OpenApi.fromApi(PublicApi)))

const docRoute = HttpRouter.use((router) => router.add("GET", "/doc", () => Effect.succeed(docResponse()))).pipe(
  Layer.provide(authOnlyRouterLayer),
)

const uiRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const client = yield* HttpClient.HttpClient
    const flags = yield* RuntimeFlags.Service
    yield* router.add("*", "/*", (request) =>
      serveUIEffect(request, { fs, client, disableEmbeddedWebUi: flags.disableEmbeddedWebUi }),
    )
  }),
).pipe(Layer.provide(authOnlyRouterLayer))

// B7 远程触发：HTTP Webhook 端点。安全约束（审查修复）：
// 1) 只接受预注册的具名任务，绝不执行请求方提供的任意命令；
// 2) 任务命令以 argv 数组固定声明，不经过 shell，杜绝注入；
// 3) 与 doc/ui 路由一致，挂 authOnlyRouterLayer 做鉴权。
const WEBHOOK_TASKS: ReadonlyMap<string, readonly string[]> = new Map([
  ["typecheck", ["bun", "run", "typecheck"]],
  ["test", ["bun", "run", "test"]],
])

const webhookRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    yield* router.add("POST", "/webhook/run", (request) =>
      Effect.gen(function* () {
        const url = new URL(request.url)
        const task = url.searchParams.get("task") ?? ""
        const argv = WEBHOOK_TASKS.get(task)
        if (!argv) {
          return HttpServerResponse.jsonUnsafe(
            { error: `未注册的任务：${task}（可用：${[...WEBHOOK_TASKS.keys()].join(", ")}）` },
            { status: 400 },
          )
        }
        // 异步执行 + 硬超时：避免长任务（typecheck/test 约 40-100 秒）阻塞 Bun.serve 事件循环
        const [file, ...args] = argv
        const outcome = yield* Effect.promise(async () => {
          const { spawn } = await import("node:child_process")
          const child = spawn(file!, args, { env: process.env, stdio: ["ignore", "pipe", "pipe"] })
          const timer = setTimeout(() => {
            try {
              child.kill("SIGKILL")
            } catch {
              // 进程可能已退出
            }
          }, 120_000)
          const collect = (stream: NodeJS.ReadableStream | null) =>
            new Promise<string>((resolve) => {
              if (!stream) return resolve("")
              let data = ""
              stream.setEncoding("utf8")
              stream.on("data", (chunk: string) => (data += chunk))
              stream.on("end", () => resolve(data))
              // spawn 失败时流可能只发 close 不发 end，兜底避免 Promise 挂起
              stream.on("close", () => resolve(data))
            })
          let spawnFailure: Error | undefined
          const exited = new Promise<number | null>((resolve) => {
            child.once("exit", (code) => resolve(code))
            // 无 error 监听时 spawn 失败（如 ENOENT）会抛未捕获异常，且 exit 永不触发导致请求挂起
            child.once("error", (cause: Error) => {
              spawnFailure = cause
              resolve(null)
            })
          })
          try {
            const [stdout, stderrText, exitCode] = await Promise.all([collect(child.stdout), collect(child.stderr), exited])
            return {
              stdout,
              stderrText: spawnFailure ? `spawn 失败：${spawnFailure.message}` : stderrText,
              exitCode,
            }
          } finally {
            clearTimeout(timer)
          }
        })
        // 合规：远程触发必须留痕（任务与退出码），并写入 error_audit 表参与留存策略
        yield* Effect.logInfo("webhook.run", {
          task,
          exitCode: outcome.exitCode,
        })
        yield* Effect.sync(() =>
          dispatchErrorAudit({
            scope: "webhook",
            level: outcome.exitCode === 0 ? "info" : "error",
            message: `task=${task} exit=${outcome.exitCode}`,
          }),
        )
        return HttpServerResponse.jsonUnsafe({
          task,
          output: outcome.stdout,
          exitCode: outcome.exitCode,
          error: outcome.stderrText || null,
        })
      }),
    )
  }),
).pipe(Layer.provide(authOnlyRouterLayer))

type RouteRequirements =
  | HttpRouter.HttpRouter
  | HttpRouter.Request<"Error", unknown>
  | HttpRouter.Request<"GlobalError", unknown>
  | HttpRouter.Request<"Requires", unknown>
  | HttpRouter.Request<"GlobalRequires", never>

const app = LayerNode.group([
  Npm.node,
  FSUtil.node,
  Database.node,
  Auth.node,
  Account.node,
  Usage.node,
  Config.node,
  Env.node,
  Git.node,
  Ripgrep.node,
  Storage.node,
  Snapshot.node,
  Plugin.node,
  ModelsDev.node,
  Provider.node,
  ProviderAuth.node,
  Agent.node,
  Skill.node,
  Discovery.node,
  Question.node,
  Permission.node,
  PermissionSaved.node,
  Todo.node,
  Session.node,
  SessionProjector.node,
  SessionStatus.node,
  BackgroundJob.node,
  RuntimeFlags.node,
  EventV2Bridge.node,
  SessionRunState.node,
  SessionProcessor.node,
  SessionCompaction.node,
  SessionRevert.node,
  SessionSummary.node,
  SessionPrompt.node,
  Instruction.node,
  LLM.node,
  LSP.node,
  MCP.node,
  McpAuth.node,
  Command.node,
  Truncate.node,
  ToolRegistry.node,
  Format.node,
  Project.node,
  Vcs.node,
  Workspace.node,
  Worktree.node,
  Installation.node,
  SessionShare.node,
  ToolOutputStore.cleanupNode,
  AttachmentStore.cleanupNode,
  InstanceStore.node,
  httpClient,
  EventV2.node,
  ProjectV2.node,
  ProjectCopy.node,
  PtyTicket.node,
])

export function createRoutes(
  corsOptions?: CorsOptions,
): Layer.Layer<never, EffectConfig.ConfigError, RouteRequirements> {
  const locationServiceMapV2 = buildLocationServiceMap()

  return (Layer.mergeAll(
    rootApiRoutes,
    eventApiRoutes,
    ptyConnectApiRoutes,
    instanceRoutes,
    serverRoutes,
    docRoute,
    uiRoute,
    webhookRoute,
  ).pipe(
    Layer.provide([
      errorLayer,
      compressionLayer,
      corsVaryFix,
      hostGuardLive,
      fenceLayer,
      cors(corsOptions),
      AppNodeBuilderV1.build(MoveSession.node, [[LocationServiceMap.node, locationServiceMapV2]]),
      HttpServer.layerServices,
    ]),
    Layer.provide(Layer.succeed(CorsConfig)(corsOptions)),
    Layer.provide(sessionLocationLayer),
    Layer.provide(locationLayer),
    Layer.provide(PtyEnvironment.layer),
    Layer.provide(
      AppNodeBuilderV1.build(SessionV2.node, [
        [LocationServiceMap.node, locationServiceMapV2],
        [SessionExecution.node, SessionExecutionLocal.node],
      ]),
    ),
    Layer.provide(
      AppNodeBuilderV1.build(WorkflowV2.node, [
        [LocationServiceMap.node, locationServiceMapV2],
        [SessionExecution.node, SessionExecutionLocal.node],
      ]),
    ),
    Layer.provide(locationServiceMapV2),

    Layer.provide(AppNodeBuilderV1.build(app)),
    // Must stay last: layers provided later in this pipe build beneath earlier ones,
    // so Observability must come after every service graph. Otherwise eagerly forked
    // fibers (e.g. the ModelsDev background refresh) capture Effect's default stdout
    // logger and corrupt the TUI (#34730).
    Layer.provideMerge(Observability.layer),
  ) as any)
}

export const routes = createRoutes()

export const webHandler = lazy(() =>
  HttpRouter.toWebHandler(routes, {
    disableLogger: true,
    memoMap,
    middleware: disposeMiddleware,
  }),
)

export * as HttpApiApp from "./server"
