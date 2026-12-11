// G2：A2A（Agent-to-Agent）多代理协作轻量级接口定义。标杆同样无标准 A2A，
// 此处仅定义兼容风格的数据结构，供后续扩展代理发现与任务交换，不引入新依赖。
import { Context, Effect, Layer, Schema } from "effect"

export const AgentCard = Schema.Struct({
  agentID: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  capabilities: Schema.Array(Schema.String),
  endpoint: Schema.String,
}).annotate({ identifier: "A2A.AgentCard" })
export type AgentCard = Schema.Schema.Type<typeof AgentCard>

export const TaskStatus = Schema.Union([
  Schema.Literal("pending"),
  Schema.Literal("running"),
  Schema.Literal("completed"),
  Schema.Literal("failed"),
  Schema.Literal("cancelled"),
]).annotate({ identifier: "A2A.TaskStatus" })
export type TaskStatus = Schema.Schema.Type<typeof TaskStatus>

export const Task = Schema.Struct({
  taskID: Schema.String,
  agentID: Schema.String,
  status: TaskStatus,
  prompt: Schema.String,
  result: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  createdAt: Schema.Number,
  completedAt: Schema.optional(Schema.Number),
}).annotate({ identifier: "A2A.Task" })
export type Task = Schema.Schema.Type<typeof Task>

export interface Interface {
  readonly registerAgent: (card: AgentCard) => Effect.Effect<void>
  readonly listAgents: () => Effect.Effect<ReadonlyArray<AgentCard>>
  readonly sendTask: (input: { agentID: string; prompt: string }) => Effect.Effect<Task>
  readonly getTask: (taskID: string) => Effect.Effect<Task | undefined>
}

