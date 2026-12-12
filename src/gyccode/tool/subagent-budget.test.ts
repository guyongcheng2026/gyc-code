// #10 子代理全局预算：滑动窗口配额（防 5 层递归指数放大成本）
import { beforeEach, describe, expect, it } from "bun:test"
import { acquireSubagentSlot, resetSubagentBudget } from "./task"

const MIN = 60 * 1000

describe("子代理滑动窗口预算", () => {
  beforeEach(() => resetSubagentBudget())

  it("窗口内累计到预算后拒绝派发", () => {
    const t0 = 1_700_000_000_000
    for (let i = 1; i <= 3; i += 1) {
      const slot = acquireSubagentSlot("ses-a", 3, t0 + i)
      expect(slot.ok).toBe(true)
      expect(slot.used).toBe(i)
    }
    const blocked = acquireSubagentSlot("ses-a", 3, t0 + 4)
    expect(blocked.ok).toBe(false)
    expect(blocked.used).toBe(3)
  })

  it("窗口过期后自动重置，不会永久耗尽", () => {
    const t0 = 1_700_000_000_000
    expect(acquireSubagentSlot("ses-b", 1, t0).ok).toBe(true)
    expect(acquireSubagentSlot("ses-b", 1, t0 + 1000).ok).toBe(false)
    // 超过 5 分钟窗口：重新计数
    const afterWindow = acquireSubagentSlot("ses-b", 1, t0 + 5 * MIN + 1)
    expect(afterWindow.ok).toBe(true)
    expect(afterWindow.used).toBe(1)
  })

  it("不同会话互不影响", () => {
    const t0 = 1_700_000_000_000
    expect(acquireSubagentSlot("ses-c", 1, t0).ok).toBe(true)
    expect(acquireSubagentSlot("ses-d", 1, t0).ok).toBe(true)
    expect(acquireSubagentSlot("ses-c", 1, t0).ok).toBe(false)
  })
})
