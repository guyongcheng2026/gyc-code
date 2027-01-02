// 统一执行管道 - 核心抽象层
// 单轮 run / 交互 default / 附着 attach 共享同一执行逻辑

import { createGyccodeClient, type GyccodeClient, type CommandV2Info } from "@gyccode/protocol/v2"
import type { PermissionRule } from "@gyccode/protocol/v2/gen/types.gen"
import { Filesystem } from "@/util/filesystem"
import { pathToFileURL } from "url"
import path from "path"
import { readStdin } from "@core/util/read-stdin"
import { logError, logWarn } from "@core/observability/log-error"
import { streamLoop } from "../cmd/run/stream-cli"

export interface PipelineInput {
  /** 用户输入文本 */
  message?: string
  /** 斜杠命令 */
  command?: string
  /** 命令参数 */
  commandArgs?: string
  /** 附件文件 */
  files?: string[]
  /** 模型规格 provider/model */
  model?: string
  /** 模型变体 */
  variant?: string
  /** Agent 名称 */
  agent?: string
  /** 是否显示思考块 */
  thinking?: boolean
  /** 自动批准权限 */
  auto?: boolean
  /** 会话 ID（继续/分叉） */
  sessionID?: string
  /** 是否继续最近会话 */
  continue?: boolean
  /** 是否分叉会话 */
  fork?: boolean
  /** 会话标题 */
  title?: string
  /** 工作目录 */
  directory?: string
  /** 远程服务器 URL (--attach) */
  attachUrl?: string
  /** 认证头 */
  attachHeaders?: Record<string, string>
  /** 输出格式 */
  format?: "default" | "json"
  /** 标准输入管道数据 */
  pipedInput?: string
}

export interface PipelineResult {
  sessionID: string
  error?: string
  exitCode: number
}

export interface SessionInfo {
  id: string
  title?: string
  directory?: string
  model?: { providerID: string; id: string; variant?: string }
  agent?: string
}

export interface ExecutionContext {
  sdk: GyccodeClient
  sessionID: string
  directory: string
  input: PipelineInput
  dynamicCommands: Map<string, CommandV2Info>
  subagents: Array<{ type: string; description?: string; status: string; at: string }>
}

// 模型输入解析：provider/model[:variant] → { providerID, modelID, variant? }
const MODEL_INPUT_CACHE_LIMIT = 1000
const modelInputCache = new Map<string, { providerID: string; modelID: string; variant?: string }>()
export function parseModelInput(value: string | undefined): { providerID: string; modelID: string; variant?: string } | undefined {
  if (!value) return undefined
  const cached = modelInputCache.get(value)
  if (cached) return cached
  const [providerID, ...rest] = value.split("/")
  // value 已判空：此处仍缺失即非法输入，按既有语义返回 undefined，交由调用方兜底
  if (providerID === undefined) return undefined
  const modelPart = rest.join("/")
  if (!modelPart) return { providerID, modelID: "" }
  const [modelID, variant] = modelPart.split(":")
  if (modelID === undefined) return undefined
  const result = { providerID, modelID, variant }
  modelInputCache.set(value, result)
  // 容量上限：长会话里换过的模型串不应无限堆积，超限按插入序淘汰最旧一条
  if (modelInputCache.size > MODEL_INPUT_CACHE_LIMIT) {
    const oldest = modelInputCache.keys().next().value
    if (oldest !== undefined) modelInputCache.delete(oldest)
  }
  return result
}

export interface ResolveFilePartsOptions {
  /** 远程 attach 模式：读取文件字节编 base64 内联发送 */
  attachMode?: boolean
  /** REPL/批量路径复用：缺失文件跳过并提示，而非抛错（与原 default/executor 语义一致） */
  skipMissing?: boolean
}

// 文件附件解析（公共实现：run 单轮 / default 交互 / executor 斜杠命令三处共用）
export async function resolveFileParts(files: string[], directory?: string, options: ResolveFilePartsOptions = {}): Promise<Array<{ type: "file"; url: string; filename: string; mime: string }>> {
  const attachMode = options.attachMode ?? false
  const skipMissing = options.skipMissing ?? false
  const parts: Array<{ type: "file"; url: string; filename: string; mime: string }> = []
  for (const filePath of files) {
    const resolved = path.resolve(directory ?? process.cwd(), filePath)
    if (!(await Filesystem.exists(resolved))) {
      if (skipMissing) {
        logWarn("cli.pipeline", `文件不存在：${filePath}`, { path: resolved })
        continue
      }
      throw new Error(`文件不存在: ${filePath}`)
    }
    const stat = Filesystem.stat(resolved)
    const isDirectory = stat?.isDirectory() ?? false
    if (attachMode && isDirectory) {
      throw new Error(`无法附加本地目录: ${filePath}`)
    }
    const mime = isDirectory ? "application/x-directory" : "text/plain"
    if (attachMode) {
      // 远程模式必须把文件字节读出并编成 base64，否则服务端只会收到空附件
      const buf = await Filesystem.readBytes(resolved)
      parts.push({
        type: "file",
        url: `data:${mime};base64,${buf.toString("base64")}`,
        filename: path.basename(resolved),
        mime,
      })
    } else {
      parts.push({
        type: "file",
        url: pathToFileURL(resolved).href,
        filename: path.basename(resolved),
        mime,
      })
    }
  }
  return parts
}

// 创建 SDK 客户端
export function createSdkClient(options: {
  baseUrl: string
  directory?: string
  fetch?: typeof fetch
  headers?: Record<string, string>
}): GyccodeClient {
  return createGyccodeClient({
    baseUrl: options.baseUrl,
    directory: options.directory,
    fetch: options.fetch,
    headers: options.headers,
  })
}

// 创建本地 SDK（内存 HTTP 服务器）
export async function createLocalSdk(directory: string): Promise<GyccodeClient> {
  const { Server } = await import("@/server/server")
  const { ServerAuth } = await import("@/server/auth")
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const headers = new Headers(request.headers)
    const auth = ServerAuth.header()
    if (auth) headers.set("Authorization", auth)
    return Server.Default().app.fetch(new Request(request, { headers }))
  }) as typeof globalThis.fetch
  return createGyccodeClient({ baseUrl: "http://gyccode.internal", fetch: fetchFn, directory })
}

// 获取动态命令列表
export async function fetchDynamicCommands(sdk: GyccodeClient, directory: string): Promise<Map<string, CommandV2Info>> {
  const commands = new Map<string, CommandV2Info>()
  try {
    const res = await sdk.v2.command.list({ location: { directory } })
    for (const item of res.data?.data ?? []) {
      if (item.name) {
        commands.set(item.name, item)
      }
    }
  } catch (e) {
    // 拉取失败时降级为仅内置命令，但必须留痕，否则用户只看到"命令不存在"无从排查
    logError("cli.pipeline", e, { directory })
  }
  return commands
}

// 会话管理
export async function resolveSession(sdk: GyccodeClient, input: PipelineInput): Promise<SessionInfo | undefined> {
  const { sessionID, continue: cont, fork } = input

  if (sessionID) {
    const current = await sdk.session.get({ sessionID }).catch((cause) => {
      logWarn("cli.pipeline", `读取会话失败：${sessionID}`, { cause: String(cause) })
      return undefined
    })
    if (!current?.data) throw new Error("会话不存在")
    let targetID = current.data.id
    if (fork) {
      const forked = await sdk.session.fork({ sessionID })
      targetID = forked.data?.id ?? current.data.id
    }
    return { id: targetID, title: current.data.title, directory: current.data.directory, model: current.data.model, agent: current.data.agent }
  }

  if (cont) {
    const list = await sdk.session.list()
    const sessions = list.data ?? []
    // -c 恢复应优先当前目录的会话：跨目录场景直接取最新根会话会恢复错项目。
    // session.list 无 directory query 参数，服务端按 Instance 目录返回，跨目录时
    // 需在客户端按 directory 二次过滤；过滤后无匹配再回退到最新的根会话。
    const roots = sessions.filter(item => !item.parentID)
    const currentDir = input.directory ?? process.cwd()
    const base = roots.find(item => item.directory === currentDir) ?? roots[0]
    if (!base) return undefined
    let targetID = base.id
    if (fork) {
      const forked = await sdk.session.fork({ sessionID: base.id })
      targetID = forked.data?.id ?? base.id
    }
    return { id: targetID, title: base.title, directory: base.directory }
  }

  // 新建会话
  const permissionRules: PermissionRule[] = [
    { permission: "question", action: "deny" as const, pattern: "*" },
    { permission: "plan_enter", action: "deny" as const, pattern: "*" },
    { permission: "plan_exit", action: "deny" as const, pattern: "*" },
  ]
  const model = parseModelInput(input.model)
  const modelConfig = model ? { id: model.modelID, providerID: model.providerID, variant: model.variant ?? input.variant } : undefined
  const created = await sdk.session.create({
    title: input.title,
    agent: input.agent,
    model: modelConfig,
    permission: permissionRules,
  })
  const id = created.data?.id
  if (!id) {
    throw new Error(`创建会话失败: ${created.error ? JSON.stringify(created.error) : "未知错误（无返回数据）"}`)
  }
  return { id, title: created.data?.title ?? "", directory: created.data?.directory }
}

// 执行单轮对话或命令
export async function executeTurn(ctx: ExecutionContext): Promise<string | undefined> {
  const { sdk, sessionID, input, dynamicCommands, subagents } = ctx

  // SSE 订阅生命周期：轮次结束（含异常路径）显式 abort——SDK 的 SSE 封装在
  // 消费结束后仅 releaseLock 不 cancel 底层连接，不 abort 会泄漏至 GC 兜底
  const sseAbort = new AbortController()
  const events = await sdk.event.subscribe()
  try {
    const completed = streamLoop({
      client: sdk,
      events,
      sessionID,
      format: input.format === "json" ? "json" : "default",
      thinking: input.thinking ?? false,
      auto: input.auto ?? false,
      question: {
        reply: (requestID, answers) => sdk.v2.session.question.reply({ sessionID, requestID, questionV2Reply: { answers } }),
        reject: (requestID) => sdk.v2.session.question.reject({ sessionID, requestID }),
      },
      onSubagent: (info) => {
        subagents.push({ ...info, at: new Date().toLocaleTimeString() })
        if (subagents.length > 100) subagents.splice(0, subagents.length - 100)
      },
    }).catch((e) => {
      logError("cli.pipeline", e, { sessionID })
      process.exitCode = 1
    })

    if (input.command) {
      const dynamic = dynamicCommands.get(input.command)
      if (dynamic) {
        const result = await sdk.session.command({ sessionID, command: dynamic.name, arguments: input.commandArgs })
        if (result.error) throw new Error(JSON.stringify(result.error))
        await completed
        return undefined
      }
      // 内置命令由调用方处理
      return "builtin"
    }

    const fileParts = await resolveFileParts(input.files ?? [], input.directory, { attachMode: !!input.attachUrl })
    const model = parseModelInput(input.model)
    const result = await sdk.session.prompt({
      sessionID,
      model: model ? { providerID: model.providerID, modelID: model.modelID } : undefined,
      agent: input.agent,
      parts: [...fileParts, { type: "text", text: input.message ?? "" }],
    })
    if (result.error) throw new Error(JSON.stringify(result.error))
    await completed
    return undefined
  } finally {
    sseAbort.abort()
  }
}

// 统一执行入口
export async function runPipeline(input: PipelineInput): Promise<PipelineResult> {
  // 解析管道输入
  const piped = input.pipedInput ?? (process.stdin.isTTY ? undefined : await readStdin())
  const message = [input.message, piped].filter(Boolean).join("\n")

  if (!message?.trim() && !input.command) {
    return { sessionID: "", error: "必须提供一条消息或一个命令", exitCode: 1 }
  }

  // 确定 SDK
  let sdk: GyccodeClient
  let directory = input.directory ?? process.cwd()

  if (input.attachUrl) {
    sdk = createSdkClient({ baseUrl: input.attachUrl, directory, headers: input.attachHeaders })
  } else {
    sdk = await createLocalSdk(directory)
  }

  // 获取动态命令
  const dynamicCommands = await fetchDynamicCommands(sdk, directory)

  // 解析会话
  const session = await resolveSession(sdk, { ...input, message })
  if (!session) return { sessionID: "", error: "解析会话失败", exitCode: 1 }

  // 执行
  const ctx: ExecutionContext = {
    sdk,
    sessionID: session.id,
    directory,
    input: { ...input, message },
    dynamicCommands,
    subagents: [],
  }

  await executeTurn(ctx)
  return { sessionID: session.id, exitCode: (process.exitCode ?? 0) as number }
}