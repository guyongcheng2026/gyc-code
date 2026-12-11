import { MessageAck, SwarmMessage, SwarmPlan, TeammateConfig } from "./types"

export function planSwarm(goal: string, availableRoles: readonly TeammateConfig[]): SwarmPlan {
  const strategy = goal.includes("debug") || goal.includes("fix")
    ? "debug-first"
    : goal.includes("explore") || goal.includes("understand")
    ? "explore-then-report"
    : "implement-and-review"

  return new SwarmPlan({
    goal,
    teammates: availableRoles,
    strategy,
  })
}

export function assignTasks(plan: SwarmPlan): Map<string, string> {
  const tasks = new Map<string, string>()
  const roleTaskMap: Record<string, string> = {
    explorer: `Explore the codebase to understand: ${plan.goal}`,
    implementer: `Implement the changes needed to: ${plan.goal}`,
    reviewer: `Review the implementation for: ${plan.goal}`,
    debugger: `Debug issues related to: ${plan.goal}`,
  }

  for (const teammate of plan.teammates) {
    const task = roleTaskMap[teammate.role] ?? `Help with: ${plan.goal}`
    tasks.set(teammate.role, task)
  }

  return tasks
}

/** G3 构造一条队内消息（task/question/result/ack）。 */
export function makeMessage(input: {
  id: string
  from: string
  to: string
  kind: SwarmMessage["kind"]
  content: string
  replyTo?: string
}): SwarmMessage {
  return new SwarmMessage({
    id: input.id,
    from: input.from,
    to: input.to,
    kind: input.kind,
    content: input.content,
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
  })
}

/** G3 生成回执：对某条消息确认投递/处理/拒绝状态。 */
export function ackMessage(
  message: SwarmMessage,
  status: MessageAck["status"],
  note?: string,
  at: number = Date.now(),
): MessageAck {
  return new MessageAck({
    messageId: message.id,
    status,
    at,
    ...(note ? { note } : {}),
  })
}

/** G3 回执查询：消息是否已被处理（processed）或至少投递（delivered）。 */
export function isAcked(
  message: SwarmMessage,
  acks: readonly MessageAck[],
  min: MessageAck["status"] = "delivered",
): boolean {
  const rank: Record<MessageAck["status"], number> = { rejected: 0, delivered: 1, processed: 2 }
  return acks.some((ack) => ack.messageId === message.id && rank[ack.status] >= rank[min])
}