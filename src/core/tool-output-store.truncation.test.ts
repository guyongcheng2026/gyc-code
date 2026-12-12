import { describe, expect, test } from "bun:test"
import { describeTruncation } from "./tool-output-store"

describe("describeTruncation", () => {
  test("行数超限 → truncatedBy=lines", () => {
    const original = Array.from({ length: 50 }, (_, i) => `line${i}`).join("\n")
    const info = describeTruncation(original, "line0", 10, 100_000)
    expect(info.truncatedBy).toBe("lines")
    expect(info.originalLines).toBe(50)
    expect(info.originalBytes).toBeGreaterThan(0)
    expect(info.firstLineExceedsLimit).toBe(false)
  })

  test("字节超限 → truncatedBy=bytes", () => {
    const original = "x".repeat(5000)
    const info = describeTruncation(original, "x".repeat(100), 1000, 100)
    expect(info.truncatedBy).toBe("bytes")
    expect(info.originalBytes).toBe(5000)
  })

  test("行数与字节都超 → lines+bytes", () => {
    const original = Array.from({ length: 10 }, () => "x".repeat(1000)).join("\n")
    const info = describeTruncation(original, "x", 3, 100)
    expect(info.truncatedBy).toBe("lines+bytes")
    expect(info.originalLines).toBe(10)
  })

  test("首行超过字节上限 → firstLineExceedsLimit", () => {
    const original = "y".repeat(500) + "\nsecond"
    const info = describeTruncation(original, "second", 100, 100)
    expect(info.firstLineExceedsLimit).toBe(true)
  })

  test("末行被切开 → lastLinePartial", () => {
    const original = "head\n" + "z".repeat(500)
    const info = describeTruncation(original, "head\n" + "z".repeat(20), 100, 100)
    expect(info.lastLinePartial).toBe(true)
  })

  test("完整末行不算 partial", () => {
    const original = "head\ntail"
    const info = describeTruncation(original, "head\ntail", 100, 100)
    expect(info.lastLinePartial).toBe(false)
  })
})
