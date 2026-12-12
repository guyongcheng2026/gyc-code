// P1-2 动态工作流编排器（对标 Claude Code Dynamic workflows）：
// Claude 产出步骤 DAG，本引擎负责批次并行执行、失败重试、依赖失败跳过、
// 断点恢复（传入既有 state 从已完成处继续）。执行本体由调用方注入 execute，
// 便于子代理/工具/命令任意驱动，也便于纯逻辑单测。

export type StepStatus = "pending" | "running" | "done" | "failed" | "skipped"

export type WorkflowStep = {
  id: string
  title: string
  /** 依赖的步骤 id；全部 done 后本步骤才可执行 */
  dependsOn?: readonly string[]
  /** 最大尝试次数（默认 1，即失败不重试） */
  maxAttempts?: number
  /** 单步超时毫秒（默认 10 分钟），超时按失败处理并进入重试/失败分支 */
  timeoutMs?: number
}

export type StepState = { status: StepStatus; attempts: number; error?: string }
export type WorkflowState = { steps: Record<string, StepState> }

export type StepResult = { ok: boolean; error?: string }
export type StepExecutor = (step: WorkflowStep) => Promise<StepResult>

/** 新建全 pending 初始状态。 */
export function initialState(steps: readonly WorkflowStep[]): WorkflowState {
  const out: WorkflowState = { steps: {} }
  for (const step of steps) out.steps[step.id] = { status: "pending", attempts: 0 }
  return out
}

/**
 * 拓扑排序校验：返回执行序，存在环或未知依赖时抛错。
 * 环是编排脚本最常见的错误，必须在执行前 fail-fast。
 */
export function topoOrder(steps: readonly WorkflowStep[]): string[] {
  const byId = new Map(steps.map((s) => [s.id, s]))
  const indegree = new Map<string, number>()
  const edges = new Map<string, string[]>()
  for (const step of steps) {
    indegree.set(step.id, 0)
    edges.set(step.id, [])
  }
  for (const step of steps) {
    for (const dep of step.dependsOn ?? []) {
      if (!byId.has(dep)) throw new Error(`步骤 ${step.id} 依赖未知步骤 ${dep}`)
      indegree.set(step.id, (indegree.get(step.id) ?? 0) + 1)
      edges.get(dep)!.push(step.id)
    }
  }
  const queue = steps.filter((s) => (indegree.get(s.id) ?? 0) === 0).map((s) => s.id)
  const order: string[] = []
  while (queue.length > 0) {
    const id = queue.shift()!
    order.push(id)
    for (const next of edges.get(id) ?? []) {
      const left = (indegree.get(next) ?? 0) - 1
      indegree.set(next, left)
      if (left === 0) queue.push(next)
    }
  }
  if (order.length !== steps.length) throw new Error("工作流存在循环依赖")
  return order
}

/** 计算当前可执行批次：自身 pending 且依赖全部 done。 */
export function readySteps(steps: readonly WorkflowStep[], state: WorkflowState): WorkflowStep[] {
  return steps.filter((step) => {
    const self = state.steps[step.id]
    if (!self || self.status !== "pending") return false
    return (step.dependsOn ?? []).every((dep) => state.steps[dep]?.status === "done")
  })
}

/** 依赖中存在 failed/skipped 的 pending 步骤应标记 skipped（避免永久阻塞）。 */
export function markBlocked(steps: readonly WorkflowStep[], state: WorkflowState): void {
  for (const step of steps) {
    const self = state.steps[step.id]
    if (!self || self.status !== "pending") continue
    const blocked = (step.dependsOn ?? []).some((dep) => {
      const s = state.steps[dep]?.status
      return s === "failed" || s === "skipped"
    })
    if (blocked) self.status = "skipped"
  }
}

export type RunResult = { ok: boolean; state: WorkflowState }

/**
 * 执行工作流：
 * - 批次并行（parallel 默认 4），批内互不依赖；
 * - 失败按 maxAttempts 重试（回到 pending 下一批再试）；
 * - 依赖失败/跳过者标记 skipped；
 * - 传入 state 可从断点继续（done 的步骤不会重跑）。
 */
export async function runWorkflow(input: {
  steps: readonly WorkflowStep[]
  execute: StepExecutor
  state?: WorkflowState
  parallel?: number
  onProgress?: (state: WorkflowState) => void
}): Promise<RunResult> {
  const { steps, execute } = input
  topoOrder(steps) // fail-fast：环/未知依赖直接抛错
  const state = input.state ?? initialState(steps)
  const parallel = Math.max(1, input.parallel ?? 4)

  for (;;) {
    markBlocked(steps, state)
    const ready = readySteps(steps, state)
    if (ready.length === 0) break

    for (let i = 0; i < ready.length; i += parallel) {
      const batch = ready.slice(i, i + parallel)
      await Promise.all(
        batch.map(async (step) => {
          const self = state.steps[step.id]!
          self.status = "running"
          self.attempts += 1
          try {
            // 单步超时（默认 10 分钟）：防止挂起步骤永久阻塞整条工作流
            const timeoutMs = step.timeoutMs ?? 10 * 60 * 1000
            let timer: ReturnType<typeof setTimeout> | undefined
            const result = await Promise.race([
              execute(step),
              new Promise<StepResult>((resolve) => {
                timer = setTimeout(() => resolve({ ok: false, error: `步骤超时（${timeoutMs}ms）` }), timeoutMs)
              }),
            ]).finally(() => {
              if (timer) clearTimeout(timer)
            })
            if (result.ok) {
              self.status = "done"
              delete self.error
            } else {
              self.error = result.error ?? "未知失败"
              self.status = self.attempts < (step.maxAttempts ?? 1) ? "pending" : "failed"
            }
          } catch (error) {
            self.error = error instanceof Error ? error.message : String(error)
            self.status = self.attempts < (step.maxAttempts ?? 1) ? "pending" : "failed"
          }
        }),
      )
      input.onProgress?.(state)
    }
  }

  markBlocked(steps, state)
  const ok = steps.every((step) => {
    const s = state.steps[step.id]
    return s?.status === "done" || s?.status === "skipped"
  }) && steps.every((step) => state.steps[step.id]?.status !== "failed")
  return { ok, state }
}
