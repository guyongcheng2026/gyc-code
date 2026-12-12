import { describe, expect, test } from "bun:test"
import type { MemoryEntry } from "../memory/memory-bridge"
import { buildMemoryReadOutput, buildMemorySearchOutput, formatMemoryEntries } from "./memory"

const entry = (key: string, value: string): MemoryEntry => ({ key, value, tags: [] })

describe("formatMemoryEntries", () => {
  test("带序号与 key 输出", () => {
    const out = formatMemoryEntries([entry("a", "第一条"), entry("b", "第二条")])
    expect(out).toBe("1. [a] 第一条\n2. [b] 第二条")
  })

  test("空列表返回空串", () => {
    expect(formatMemoryEntries([])).toBe("")
  })
})

describe("buildMemorySearchOutput", () => {
  test("无命中给出明确提示", () => {
    expect(buildMemorySearchOutput("k8s", [])).toBe('No memory matched "k8s".')
  })

  test("单条命中用单数", () => {
    const out = buildMemorySearchOutput("bun", [entry("m1", "项目用 bun")])
    expect(out).toContain("Found 1 memory entry")
    expect(out).toContain("[m1] 项目用 bun")
  })

  test("多条命中用复数", () => {
    const out = buildMemorySearchOutput("bun", [entry("m1", "a"), entry("m2", "b")])
    expect(out).toContain("Found 2 memory entries")
  })
})

describe("buildMemoryReadOutput", () => {
  test("按 key 读取单条", () => {
    const out = buildMemoryReadOutput([entry("m1", "内容")], "m1")
    expect(out).toBe("[m1]\n内容")
  })

  test("key 不存在给出提示", () => {
    expect(buildMemoryReadOutput([entry("m1", "内容")], "missing")).toBe('No memory entry with key "missing".')
  })

  test("省略 key 列出全部", () => {
    const out = buildMemoryReadOutput([entry("m1", "a"), entry("m2", "b")])
    expect(out).toContain("2 memory entries")
    expect(out).toContain("[m1] a")
  })

  test("空记忆给出提示", () => {
    expect(buildMemoryReadOutput([])).toBe("Memory is empty.")
  })
})
