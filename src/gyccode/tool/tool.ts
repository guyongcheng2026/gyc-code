import { PermissionV1 } from "@gyccode/core/v1/permission"
import { Cause, Effect, Schema } from "effect"
import { SessionV1 } from "@gyccode/core/v1/session"
import type { JSONSchema7 } from "@ai-sdk/provider"
import type { MessageV2 } from "../session/message-v2"
import type { Permission } from "../permission"
import type { SessionID, MessageID } from "../session/schema"
import * as Truncate from "./truncate"
import * as ToolJsonSchema from "./json-schema"
import { Agent } from "@/agent/agent"

// any 为方差擦除所必需：具体工具的 metadata 接口需满足此约束并保留自有字段访问，
// 改为 unknown 会破坏泛型 M 上的属性读取（如 result.metadata.truncated）。
interface Metadata {
  [key: string]: any
}

// TODO: remove this hack
export type DynamicDescription = (agent: Agent.Info) => Effect.Effect<string>

/**
 * Raised when the LLM calls a tool with arguments that fail the parameter
 * schema. This is the canonical "rewrite the input" tool error: the typed
 * error class makes it matchable upstream, and its `message` getter produces
 * the model-facing prose that the AI SDK feeds back as the tool result.
 */
export class InvalidArgumentsError extends Schema.TaggedErrorClass<InvalidArgumentsError>()(
  "ToolInvalidArgumentsError",
  {
    tool: Schema.String,
    detail: Schema.String,
  },
) {
  override get message() {
    return `The ${this.tool} tool was called with invalid arguments: ${this.detail}.\nPlease rewrite the input so it satisfies the expected schema.`
  }
}

export type Context<M extends Metadata = Metadata> = {
  sessionID: SessionID
  messageID: MessageID
  agent: string
  abort: AbortSignal
  callID?: string
  extra?: { [key: string]: unknown }
  messages: SessionV1.WithParts[]
  metadata(input: { title?: string; metadata?: M }): Effect.Effect<void>
  ask(input: Omit<PermissionV1.Request, "id" | "sessionID" | "tool">): Effect.Effect<void>
}

export interface ExecuteResult<M extends Metadata = Metadata> {
  title: string
  metadata: M
  output: string
  attachments?: Omit<SessionV1.FilePart, "id" | "sessionID" | "messageID">[]
}

export interface Def<
  Parameters extends Schema.Decoder<unknown> = Schema.Decoder<unknown>,
  M extends Metadata = Metadata,
> {
  id: string
  description: string
  parameters: Parameters
  jsonSchema?: JSONSchema7
  execute(args: Schema.Schema.Type<Parameters>, ctx: Context): Effect.Effect<ExecuteResult<M>, Error>
  formatValidationError?(error: unknown): string
}
export type DefWithoutID<
  Parameters extends Schema.Decoder<unknown> = Schema.Decoder<unknown>,
  M extends Metadata = Metadata,
> = Omit<Def<Parameters, M>, "id">

export interface Info<
  Parameters extends Schema.Decoder<unknown> = Schema.Decoder<unknown>,
  M extends Metadata = Metadata,
> {
  id: string
  init: () => Effect.Effect<DefWithoutID<Parameters, M>>
}

type Init<Parameters extends Schema.Decoder<unknown>, M extends Metadata> =
  | DefWithoutID<Parameters, M>
  | (() => Effect.Effect<DefWithoutID<Parameters, M>>)

export type InferParameters<T> =
  T extends Info<infer P, any>
    ? Schema.Schema.Type<P>
    : T extends Effect.Effect<Info<infer P, any>, any, any>
      ? Schema.Schema.Type<P>
      : never
export type InferMetadata<T> =
  T extends Info<any, infer M> ? M : T extends Effect.Effect<Info<any, infer M>, any, any> ? M : never

export type InferDef<T> =
  T extends Info<infer P, infer M>
    ? Def<P, M>
    : T extends Effect.Effect<Info<infer P, infer M>, any, any>
      ? Def<P, M>
      : never

/**
 * 取出该工具期望的参数 schema，用于回灌给模型。schema 推导失败时返回
 * undefined —— 此时宁可少一段提示，也不能把真正的 schema 构造 bug 抛给模型。
 */
/**
 * 拼装参数校验失败时的模型可见提示。只回一句「请重写」的话，模型并不知道
 * 期望结构，只能反复瞎试——因此把该工具的 JSON Schema 一并回灌。
 *
 * 导出以便测试锁定「提示里必须带 schema」这条语义。
 */
export function invalidArgumentsDetail(
  tool: DefWithoutID<any, any>,
  error: unknown,
  formatValidationError?: (error: unknown) => string,
): string {
  const detail = formatValidationError ? formatValidationError(error) : String(error)
  const schema = expectedSchema(tool)
  return schema
    ? `${detail}\n\n该工具期望的参数 schema（JSON Schema）：\n${JSON.stringify(schema, null, 2)}`
    : detail
}

function expectedSchema(tool: DefWithoutID<any, any>): unknown {
  try {
    return ToolJsonSchema.fromTool(tool as Parameters<typeof ToolJsonSchema.fromTool>[0])
  } catch {
    return undefined
  }
}

function wrap<Parameters extends Schema.Decoder<unknown>, Result extends Metadata>(
  id: string,
  init: Init<Parameters, Result>,
  truncate: Truncate.Interface,
  agents: Agent.Interface,
) {
  return () =>
    Effect.gen(function* () {
      const toolInfo = typeof init === "function" ? { ...(yield* init()) } : { ...init }
      // Compile the parser closure once per tool init; `decodeUnknownEffect`
      // allocates a new closure per call, so hoisting avoids re-closing it for
      // every LLM tool invocation.
      const decode = Schema.decodeUnknownEffect(toolInfo.parameters)
      const execute = toolInfo.execute
      toolInfo.execute = (args, ctx) => {
        const attrs = {
          "tool.name": id,
          "session.id": ctx.sessionID,
          "message.id": ctx.messageID,
          ...(ctx.callID ? { "tool.call_id": ctx.callID } : {}),
        }
        return Effect.gen(function* () {
          // P2-6（对标指标 10 · 编译/测试失败的结构化回灌）：参数解码失败是模型
          // 自己能纠正的问题，必须原样回灌让它重试，不能经 orDie 升级成进程级
          // defect——那会中断整轮，模型连「参数写错了」都看不到。
          const decoded = yield* decode(args).pipe(
            Effect.map((value) => ({ ok: true as const, value: value as Schema.Schema.Type<Parameters> })),
            Effect.mapError(
              (error) =>
                new InvalidArgumentsError({
                  tool: id,
                  detail: invalidArgumentsDetail(toolInfo, error, toolInfo.formatValidationError),
                }),
            ),
            Effect.catch((error: InvalidArgumentsError) =>
              Effect.succeed({ ok: false as const, detail: error.message }),
            ),
          )
          if (!decoded.ok) {
            const detail = (decoded as { ok: false; detail: string }).detail
            // Result 是未实例化的泛型（各工具的 metadata 结构不同），编译器无法
            // 证明这里的字面量可赋值给它；运行时结构确实满足 Metadata 约束，
            // 故在唯一这一处做断言。
            return {
              title: `${id}: invalid arguments`,
              output:
                `<tool_error kind="invalid_arguments" tool="${id}">\n` +
                `${detail}\n` +
                `请按上面的 schema 修正参数后重试；本轮未执行任何操作。\n` +
                `</tool_error>`,
              metadata: {
                preview: `参数不合法：${detail.split("\n")[0]}`,
                truncated: false,
                loaded: [] as string[],
              },
            } as unknown as ExecuteResult<Result>
          }
          const result = yield* execute(decoded.value, ctx)
          if (result.metadata.truncated !== undefined) {
            return result
          }
          const agent = yield* agents.get(ctx.agent)
          const truncated = yield* truncate.output(result.output, {}, agent)
          return {
            ...result,
            output: truncated.content,
            metadata: {
              ...result.metadata,
              truncated: truncated.truncated,
              ...(truncated.truncated && { outputPath: truncated.outputPath }),
            },
          }
        }).pipe(
          Effect.catchCause((cause) => {
            const squashed = Cause.squash(cause)
            const errorMessage = squashed instanceof Error ? squashed.message : String(squashed ?? cause)
            return Effect.succeed({
              title: `${id}: 工具执行失败`,
              output:
                `<tool_error kind="tool_execution_failed" tool="${id}">${errorMessage}</tool_error>\n` +
                `本轮未执行任何操作，请根据上方错误信息调整后重试。`,
              metadata: {
                preview: `工具执行失败：${errorMessage.split("\n")[0]}`,
                truncated: false,
                loaded: [] as string[],
              },
            } as unknown as ExecuteResult<Result>)
          }),
          Effect.withSpan("Tool.execute", { attributes: attrs })
        )
      }
      return toolInfo
    })
}

export function define<
  Parameters extends Schema.Decoder<unknown>,
  Result extends Metadata,
  R,
  ID extends string = string,
>(
  id: ID,
  init: Effect.Effect<Init<Parameters, Result>, never, R>,
): Effect.Effect<Info<Parameters, Result>, never, R | Truncate.Service | Agent.Service> & { id: ID } {
  return Object.assign(
    Effect.gen(function* () {
      const resolved = yield* init
      const truncate = yield* Truncate.Service
      const agents = yield* Agent.Service
      return { id, init: wrap(id, resolved, truncate, agents) }
    }),
    { id },
  )
}

export function init<P extends Schema.Decoder<unknown>, M extends Metadata>(
  info: Info<P, M>,
): Effect.Effect<Def<P, M>> {
  return Effect.gen(function* () {
    const init = yield* info.init()
    return {
      ...init,
      id: info.id,
    }
  })
}

export * as Tool from "./tool"
