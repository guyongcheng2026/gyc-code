import { describe, expect, test } from "bun:test"
import { resolveTriggerOffset } from "./autocomplete-offset"

describe("resolveTriggerOffset", () => {
  test("光标未同步(0)且文本非空 → 用文本长度兜底（修复首次输入 / 不弹面板）", () => {
    expect(resolveTriggerOffset(0, 1)).toBe(1)
    expect(resolveTriggerOffset(0, 5)).toBe(5)
  })

  test("空输入 → 保持 0（不触发）", () => {
    expect(resolveTriggerOffset(0, 0)).toBe(0)
  })

  test("真实光标偏移非 0 时原样返回（不改变既有行为）", () => {
    expect(resolveTriggerOffset(3, 10)).toBe(3)
    expect(resolveTriggerOffset(1, 1)).toBe(1)
  })
})
