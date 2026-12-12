// P1-2 动态工作流编排器：拓扑校验 / 批次并行 / 重试 / 依赖跳过 / 断点恢复
import { describe, expect, it } from "bun:test"
import { initialState, readySteps, runWorkflow, topoOrder } from "./orchestrator"

const steps = [
  { id: "plan", title: "规划" },
  { id: "impl", title: "实现", dependsOn: ["plan"] },
  { id: "test", title: "测试", dependsOn: ["impl"] },
  { id: "docs", title: "文档", dependsOn: ["impl"] },
]

describe("topoOrder", () => {
  it("返回满足依赖的执行序", () => {
    const order = topoOrder(steps)
    expect(order[0]).toBe("plan")
    expect(order.indexOf("impl")).toBeLessThan(order.indexOf("test"))
    expect(order.indexOf("impl")).toBeLessThan(order.indexOf("docs"))
  })

  it("循环依赖抛错", () => {
    expect(() =>
      topoOrder([
        { id: "a", title: "a", dependsOn: ["b"] },
        { id: "b", title: "b", dependsOn: ["a"] },
      ]),
    ).toThrow()
  })

  it("未知依赖抛错", () => {
    expect(() => topoOrder([{ id: "a", title: "a", dependsOn: ["nope"] }])).toThrow()
  })
})

describe("runWorkflow", () => {
  it("按依赖顺序全部执行成功", async () => {
    const seen: string[] = []
    const result = await runWorkflow({
      steps,
      execute: async (step) => {
        seen.push(step.id)
        return { ok: true }
      },
    })
    expect(result.ok).toBe(true)
    expect(seen[0]).toBe("plan")
    expect(seen).toContain("test")
    expect(seen).toContain("docs")
    expect(Object.values(result.state.steps).every((s) => s.status === "done")).toBe(true)
  })

  it("无依赖步骤同批并行执行", async () => {
    let concurrent = 0
    let peak = 0
    const result = await runWorkflow({
      steps: [
        { id: "a", title: "a" },
        { id: "b", title: "b" },
        { id: "c", title: "c" },
      ],
      parallel: 3,
      execute: async () => {
        concurrent += 1
        peak = Math.max(peak, concurrent)
        await new Promise((r) => setTimeout(r, 20))
        concurrent -= 1
        return { ok: true }
      },
    })
    expect(result.ok).toBe(true)
    expect(peak).toBeGreaterThan(1)
  })

  it("失败按 maxAttempts 重试后成功", async () => {
    let attempts = 0
    const result = await runWorkflow({
      steps: [{ id: "flaky", title: "flaky", maxAttempts: 3 }],
      execute: async () => {
        attempts += 1
        return { ok: attempts >= 3 }
      },
    })
    expect(result.ok).toBe(true)
    expect(attempts).toBe(3)
  })

  it("依赖失败则下游跳过且整体失败", async () => {
    const result = await runWorkflow({
      steps,
      execute: async (step) => (step.id === "impl" ? { ok: false, error: "boom" } : { ok: true }),
    })
    expect(result.ok).toBe(false)
    expect(result.state.steps.impl?.status).toBe("failed")
    expect(result.state.steps.test?.status).toBe("skipped")
    expect(result.state.steps.docs?.status).toBe("skipped")
  })

  it("断点恢复：已完成的步骤不重跑", async () => {
    const base = initialState(steps)
    base.steps.plan = { status: "done", attempts: 1 }
    const seen: string[] = []
    const result = await runWorkflow({
      steps,
      state: base,
      execute: async (step) => {
        seen.push(step.id)
        return { ok: true }
      },
    })
    expect(result.ok).toBe(true)
    expect(seen).not.toContain("plan")
    expect(seen).toContain("impl")
  })

  it("readySteps 只返回依赖已完成的待办", () => {
    const state = initialState(steps)
    expect(readySteps(steps, state).map((s) => s.id)).toEqual(["plan"])
    state.steps.plan = { status: "done", attempts: 1 }
    expect(readySteps(steps, state).map((s) => s.id)).toEqual(["impl"])
  })
})
