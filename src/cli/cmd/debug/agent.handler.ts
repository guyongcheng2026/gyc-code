import { PermissionV1 } from "@gyccode/core/v1/permission"
import { EOL } from "os"
import { SessionV1 } from "@gyccode/core/v1/session"
import { basename } from "path"
import { Cause, Effect } from "effect"
import { Agent } from "@/agent/agent"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import type { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID } from "@/session/schema"
import { ToolRegistry } from "@/tool/registry"
import { Permission } from "@/permission"
import { fail } from "../../effect-cmd"
import { InstanceRef } from "@/effect/instance-ref"
import type { InstanceContext } from "@/project/instance-context"

export const debugAgent = Effect.fn("Cli.debug.agent")(function* (args: {
  name: string
  tool?: string
  params?: string
}) {
  const ctx = yield* InstanceRef
  if (!ctx) return
  return yield* run(args, ctx)
})

const run = Effect.fn("Cli.debug.agent.body")(function* (
  args: { name: string; tool?: string; params?: string },
  ctx: InstanceContext,
) {
  const agentName = args.name
  const agent = yield* Agent.Service.use((svc) => svc.get(agentName))
  if (!agent) {
    process.stderr.write(
      `Agent ${agentName} not found, run '${basename(process.execPath)} agent list' to get an agent list` + EOL,
    )
    return yield* fail("", 1)
  }
  const availableTools = yield* getAvailableTools(agent)
  const resolvedTools = resolveTools(agent, availableTools)
  const toolID = args.tool
  if (toolID) {
    const tool = availableTools.find((item) => item.id === toolID)
    if (!tool) {
      process.stderr.write(`智能体 ${agentName} 中未找到工具 ${toolID}` + EOL)
      return yield* fail("", 1)
    }
    if (resolvedTools[toolID] === false) {
      process.stderr.write(`智能体 ${agentName} 中已禁用工具 ${toolID}` + EOL)
      return yield* fail("", 1)
    }
    const params = parseToolParams(args.params)
    const toolCtx = yield* createToolContext(agent, ctx)
    const result = yield* tool.execute(params, toolCtx).pipe(
      Effect.catch((error) => fail(error instanceof Error ? error.message : String(error))),
    )
    process.stdout.write(JSON.stringify({ tool: toolID, input: params, result }, null, 2) + EOL)
    return
  }

  const output = {
    ...agent,
    tools: resolvedTools,
  }
  process.stdout.write(JSON.stringify(output, null, 2) + EOL)
})

const getAvailableTools = Effect.fn("Cli.debug.agent.getAvailableTools")(function* (agent: Agent.Info) {
  const provider = yield* Provider.Service
  const registry = yield* ToolRegistry.Service
  const model =
    agent.model ??
    (yield* provider.defaultModel().pipe(
      Effect.matchCauseEffect({
        onSuccess: Effect.succeed,
        onFailure: (cause) => {
          const error = Cause.squash(cause) as Provider.DefaultModelError
          if (error instanceof Provider.ModelNotFoundError) {
            return fail(`未找到模型：${error.providerID}/${error.modelID}`)
          }
          if (error instanceof Provider.NoModelsError) return fail(`该服务商下没有可用模型：${error.providerID}`)
          return fail("未找到服务商")
        },
      }),
    ))
  return yield* registry.tools({ ...model, agent })
})

function resolveTools(agent: Agent.Info, availableTools: { id: string }[]) {
  const disabled = Permission.disabled(
    availableTools.map((tool) => tool.id),
    agent.permission,
  )
  const resolved: Record<string, boolean> = {}
  for (const tool of availableTools) {
    resolved[tool.id] = !disabled.has(tool.id)
  }
  return resolved
}

// P1 安全修复：检测可疑模式，防止注入
const DANGEROUS_PATTERNS = [
  /[;]/,
  /await\s/,
  /yield\s/,
  /async\s*\(/,
  /function\s*\(/,
  /=>\s*{/,
  /import\s*\(/,
  /require\s*\(/,
  /process\./,
  /global\./,
  /globalThis\./,
  /\beval\b/,
  /\bFunction\b/,
  /\$\{.*\}/,
]

function isDangerous(input: string): boolean {
  return DANGEROUS_PATTERNS.some((pattern) => pattern.test(input))
}

/**
 * 最小对象字面量解析器：支持 JSON 超集（未加引号 key、单引号字符串、尾随逗号）。
 * 从解析层消除 `new Function` 表达式求值：不经过任何求值器，输入只可能被
 * 解析为 值/对象/数组，无法触发代码执行、原型污染或 getter 副作用。
 */
const LITERAL = (() => {
  let src = ""
  let pos = 0

  const err = () => new SyntaxError(`第 ${pos} 字符处语法错误（仅支持 JSON 或简单对象字面量）：${src.slice(pos, pos + 40)}`)
  const ws = () => { while (pos < src.length && /\s/.test(src[pos]!)) pos++ }
  const peek = () => src[pos]

  function parseValue(): unknown {
    ws()
    const c = peek()
    if (c === "{") return parseObject()
    if (c === "[") return parseArray()
    if (c === '"' || c === "'") return parseString()
    if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) return parseNumber()
    if (src.startsWith("true", pos)) { pos += 4; return true }
    if (src.startsWith("false", pos)) { pos += 5; return false }
    if (src.startsWith("null", pos)) { pos += 4; return null }
    throw err()
  }

  function parseString(): string {
    const quote = peek()
    pos++
    let out = ""
    for (;;) {
      const c = peek()
      if (c === undefined) throw err()
      if (c === quote) { pos++; return out }
      if (c === "\\") {
        pos++
        const e = peek()
        if (e === "n") out += "\n"
        else if (e === "t") out += "\t"
        else if (e === "r") out += "\r"
        else if (e === "b") out += "\b"
        else if (e === "f") out += "\f"
        else if (e === "u") {
          const hex = src.slice(pos + 1, pos + 5)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw err()
          out += String.fromCharCode(parseInt(hex, 16))
          pos += 4
        } else if (e !== undefined) out += e
        else throw err()
        pos++
      } else {
        out += c!
        pos++
      }
    }
  }

  function parseNumber(): number {
    ws()
    const start = pos
    if (peek() === "-") pos++
    while (pos < src.length && /[\d.eE+-]/.test(src[pos]!)) pos++
    const num = Number(src.slice(start, pos))
    if (Number.isNaN(num)) throw err()
    return num
  }

  function parseArray(): unknown[] {
    pos++
    const out: unknown[] = []
    ws()
    if (peek() === "]") { pos++; return out }
    for (;;) {
      out.push(parseValue())
      ws()
      const c = peek()
      if (c === ",") { pos++; continue }
      if (c === "]") { pos++; return out }
      throw err()
    }
  }

  function parseObject(): Record<string, unknown> {
    pos++
    const out: Record<string, unknown> = {}
    ws()
    if (peek() === "}") { pos++; return out }
    for (;;) {
      ws()
      let key: string
      const c = peek()
      if (c === '"' || c === "'") key = parseString()
      else {
        const ks = pos
        while (pos < src.length && /[A-Za-z0-9_$]/.test(src[pos]!)) pos++
        if (pos === ks) throw err()
        key = src.slice(ks, pos)
      }
      ws()
      if (peek() !== ":") throw err()
      pos++
      out[key] = parseValue()
      ws()
      const n = peek()
      if (n === ",") { pos++; ws(); if (peek() === "}") { pos++; return out }; continue }
      if (n === "}") { pos++; return out }
      throw err()
    }
  }

  return (input: string): Record<string, unknown> => {
    src = input
    pos = 0
    ws()
    const result = parseValue()
    ws()
    if (pos !== src.length) throw err()
    if (result === null || typeof result !== "object" || Array.isArray(result)) throw new SyntaxError("工具参数必须是对象")
    return result as Record<string, unknown>
  }
})()

/** 供单测直接验证（导出仅测试用；生产入口不变）。 */
export { parseToolParams }

function parseToolParams(input?: string) {
  if (!input) return {}
  const trimmed = input.trim()
  if (trimmed.length === 0) return {}

  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("工具参数必须是对象")
    }
    return parsed as Record<string, unknown>
  } catch {
    // JSON 失败后尝试兼容「未加引号 key / 单引号」的简单对象字面量。
    // 命中危险模式（如 ${}、process、Function）或解析失败时给出明确指引。
    if (isDangerous(trimmed)) {
      throw new Error("在 --params 中检测到可疑模式。请使用 JSON 格式。")
    }
    try {
      return LITERAL(trimmed)
    } catch (literalError) {
      throw new Error(
        `--params 解析失败。请使用 JSON 或简单的 JS 对象字面量（支持未引号 key 与单引号字符串）。JSON 错误：${(literalError as Error).message}。`,
        { cause: literalError },
      )
    }
  }
}

const createToolContext = Effect.fn("Cli.debug.agent.createToolContext")(function* (
  agent: Agent.Info,
  ctx: InstanceContext,
) {
  const sessionSvc = yield* Session.Service
  const session = yield* sessionSvc.create({ title: `Debug tool run (${agent.name})` })
  const messageID = MessageID.ascending()
  const model = agent.model
    ? agent.model
    : yield* Effect.gen(function* () {
        const provider = yield* Provider.Service
        return yield* provider.defaultModel().pipe(
          Effect.matchCauseEffect({
            onSuccess: Effect.succeed,
            onFailure: (cause) => {
              const error = Cause.squash(cause) as Provider.DefaultModelError
              if (error instanceof Provider.ModelNotFoundError) {
                return fail(`未找到模型：${error.providerID}/${error.modelID}`)
              }
              if (error instanceof Provider.NoModelsError)
                return fail(`该服务商下没有可用模型：${error.providerID}`)
              return fail("未找到服务商")
            },
          }),
        )
      })
  const now = Date.now()
  const message: SessionV1.Assistant = {
    id: messageID,
    sessionID: session.id,
    role: "assistant",
    time: { created: now },
    parentID: messageID,
    modelID: model.modelID,
    providerID: model.providerID,
    mode: "debug",
    agent: agent.name,
    path: {
      cwd: ctx.directory,
      root: ctx.worktree,
    },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }
  yield* sessionSvc.updateMessage(message)

  const ruleset = Permission.merge(agent.permission, session.permission ?? [])

  return {
    sessionID: session.id,
    messageID,
    callID: PartID.ascending(),
    agent: agent.name,
    abort: new AbortController().signal,
    messages: [],
    metadata: () => Effect.void,
    ask(req: Omit<PermissionV1.Request, "id" | "sessionID" | "tool">) {
      return Effect.sync(() => {
        for (const pattern of req.patterns) {
          const rule = Permission.evaluate(req.permission, pattern, ruleset)
          if (rule.action === "deny") {
            throw new PermissionV1.DeniedError({ ruleset })
          }
        }
      })
    },
  }
})
