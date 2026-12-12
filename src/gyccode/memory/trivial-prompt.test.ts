import { describe, expect, test } from "bun:test"
import { isTrivialPrompt } from "./memory-bridge"

describe("isTrivialPrompt", () => {
  test("空输入与斜杠命令视为无检索价值", () => {
    expect(isTrivialPrompt("")).toBe(true)
    expect(isTrivialPrompt("   ")).toBe(true)
    expect(isTrivialPrompt(undefined)).toBe(true)
    expect(isTrivialPrompt("/status")).toBe(true)
  })

  test("纯寒暄/确认命中", () => {
    expect(isTrivialPrompt("hi")).toBe(true)
    expect(isTrivialPrompt("hi!")).toBe(true)
    expect(isTrivialPrompt("thanks :)")).toBe(true)
    expect(isTrivialPrompt("done???")).toBe(true)
    expect(isTrivialPrompt("OK")).toBe(true)
  })

  test("中文寒暄/确认命中（谷总高频场景）", () => {
    expect(isTrivialPrompt("继续")).toBe(true)
    expect(isTrivialPrompt("好的")).toBe(true)
    expect(isTrivialPrompt("收到！")).toBe(true)
    expect(isTrivialPrompt("明白了")).toBe(false) // 「明白了」不在白名单，保守不跳过
    expect(isTrivialPrompt("行")).toBe(true)
  })

  test("带实义内容的句子不命中", () => {
    expect(isTrivialPrompt("k8s")).toBe(false)
    expect(isTrivialPrompt("yolo")).toBe(false)
    expect(isTrivialPrompt("note")).toBe(false)
    expect(isTrivialPrompt("行高改成 1.5")).toBe(false) // 中文前缀不得误伤
    expect(isTrivialPrompt("hi there, fix the bug")).toBe(false)
    expect(isTrivialPrompt("why does the build fail")).toBe(false)
  })
})
