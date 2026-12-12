import { describe, expect, test } from "bun:test"
import { buildCompactionSnapshot, matchesCompactionSnapshot, parseCompactionSnapshot } from "./compaction-snapshot"

const tools = [
  { name: "bash", description: "run a command" },
  { name: "read", description: "read a file" },
]

describe("compaction snapshot", () => {
  test("构建后能原样解析", () => {
    const raw = buildCompactionSnapshot({ system: [{ type: "text", text: "sys" }], tools })
    const parsed = parseCompactionSnapshot(raw)
    expect(parsed?.tools.length).toBe(2)
    expect(parsed?.tools[0]!.name).toBe("bash")
    expect(parsed?.system).toEqual([{ type: "text", text: "sys" }])
  })

  test("损坏或空快照返回 undefined（调用方回落现状）", () => {
    expect(parseCompactionSnapshot(undefined)).toBeUndefined()
    expect(parseCompactionSnapshot("")).toBeUndefined()
    expect(parseCompactionSnapshot("{not json")).toBeUndefined()
    expect(parseCompactionSnapshot(JSON.stringify({ system: 1, tools: "bad" }))).toBeUndefined()
    expect(parseCompactionSnapshot(JSON.stringify({ system: 1, tools: [{ name: 1 }] }))).toBeUndefined()
  })

  test("字节一致 → 命中快照", () => {
    const raw = buildCompactionSnapshot({ system: "s", tools })
    const parsed = parseCompactionSnapshot(raw)!
    expect(matchesCompactionSnapshot({ system: "s", tools }, parsed)).toBe(true)
  })

  test("工具描述变了 → 不命中（缓存本该重算，不套旧快照）", () => {
    const raw = buildCompactionSnapshot({ system: "s", tools })
    const parsed = parseCompactionSnapshot(raw)!
    expect(
      matchesCompactionSnapshot(
        { system: "s", tools: [{ name: "bash", description: "changed" }, tools[1]!] },
        parsed,
      ),
    ).toBe(false)
  })

  test("system 变了 → 不命中", () => {
    const raw = buildCompactionSnapshot({ system: "s", tools })
    const parsed = parseCompactionSnapshot(raw)!
    expect(matchesCompactionSnapshot({ system: "other", tools }, parsed)).toBe(false)
  })

  test("无快照 → 不命中", () => {
    expect(matchesCompactionSnapshot({ system: "s", tools }, undefined)).toBe(false)
  })
})
