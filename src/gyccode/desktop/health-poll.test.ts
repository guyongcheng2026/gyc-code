// P2-6 桌面启动编排：健康检查轮询（就绪 / 超时 / 异常重试）
import { describe, expect, it } from "bun:test"
import { pollHealth } from "./launcher"

describe("pollHealth", () => {
  it("第 3 次就绪时返回 ready 与尝试次数", async () => {
    let calls = 0
    const result = await pollHealth(
      async () => {
        calls += 1
        return calls >= 3
      },
      { intervalMs: 1, timeoutMs: 1000 },
    )
    expect(result.ready).toBe(true)
    expect(result.attempts).toBe(3)
  })

  it("检查抛错视为未就绪继续重试", async () => {
    let calls = 0
    const result = await pollHealth(
      async () => {
        calls += 1
        if (calls < 2) throw new Error("ECONNREFUSED")
        return true
      },
      { intervalMs: 1, timeoutMs: 1000 },
    )
    expect(result.ready).toBe(true)
    expect(result.attempts).toBe(2)
  })

  it("始终不就绪则超时返回 ready=false", async () => {
    const result = await pollHealth(async () => false, { intervalMs: 1, timeoutMs: 20 })
    expect(result.ready).toBe(false)
    expect(result.attempts).toBeGreaterThan(1)
  })
})
