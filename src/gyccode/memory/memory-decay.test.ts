// E1 记忆时效衰减：半衰期 30 天，<=0 关闭
import { describe, expect, it } from "bun:test"
import { memoryDecayFactor } from "./memory-bridge"

const DAY = 24 * 60 * 60 * 1000

describe("memoryDecayFactor", () => {
  it("新记忆权重为 1", () => {
    expect(memoryDecayFactor(0)).toBe(1)
  })

  it("半衰期处衰减为 0.5", () => {
    expect(memoryDecayFactor(30 * DAY, 30)).toBeCloseTo(0.5, 6)
    expect(memoryDecayFactor(60 * DAY, 30)).toBeCloseTo(0.25, 6)
  })

  it("半衰期可配置", () => {
    expect(memoryDecayFactor(7 * DAY, 7)).toBeCloseTo(0.5, 6)
    expect(memoryDecayFactor(7 * DAY, 14)).toBeCloseTo(Math.SQRT1_2, 6)
  })

  it("半衰期 <= 0 或非法值时关闭衰减", () => {
    expect(memoryDecayFactor(100 * DAY, 0)).toBe(1)
    expect(memoryDecayFactor(100 * DAY, -1)).toBe(1)
    expect(memoryDecayFactor(100 * DAY, Number.NaN)).toBe(1)
  })

  it("负年龄按 0 处理（时钟回拨不放大权重）", () => {
    expect(memoryDecayFactor(-5 * DAY, 30)).toBe(1)
  })
})
