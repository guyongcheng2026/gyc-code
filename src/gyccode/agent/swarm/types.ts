import { Schema } from "effect"

export const TeammateRole = Schema.Union([
  Schema.Literal("explorer"),
  Schema.Literal("implementer"),
  Schema.Literal("reviewer"),
  Schema.Literal("debugger"),
])
export type TeammateRole = typeof TeammateRole.Type

export class TeammateConfig extends Schema.Class<TeammateConfig>("TeammateConfig")({
  role: TeammateRole,
  model: Schema.optional(Schema.String),
  maxSteps: Schema.optional(Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)))),
  systemPrompt: Schema.optional(Schema.String),
}) {}

export class TeammateResult extends Schema.Class<TeammateResult>("TeammateResult")({
  role: TeammateRole,
  success: Schema.Boolean,
  summary: Schema.String,
  stepsCompleted: Schema.Number,
  output: Schema.optional(Schema.String),
}) {}

export class SwarmPlan extends Schema.Class<SwarmPlan>("SwarmPlan")({
  goal: Schema.String,
  teammates: Schema.Array(TeammateConfig),
  strategy: Schema.String,
}) {}

/** G3 队内消息：task=派发任务，question=提问，result=结果，ack=回执确认。 */
export class SwarmMessage extends Schema.Class<SwarmMessage>("SwarmMessage")({
  id: Schema.String,
  from: Schema.String,
  to: Schema.String,
  kind: Schema.Union([
    Schema.Literal("task"),
    Schema.Literal("question"),
    Schema.Literal("result"),
    Schema.Literal("ack"),
  ]),
  content: Schema.String,
  /** 针对哪条消息的回应（question/ack 时填写）。 */
  replyTo: Schema.optional(Schema.String),
}) {}

/** G3 回执：消息投递/处理状态，保证 SendMessage 语义可确认。 */
export class MessageAck extends Schema.Class<MessageAck>("MessageAck")({
  messageId: Schema.String,
  status: Schema.Union([
    Schema.Literal("delivered"),
    Schema.Literal("processed"),
    Schema.Literal("rejected"),
  ]),
  at: Schema.Number,
  note: Schema.optional(Schema.String),
}) {}
