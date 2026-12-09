import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { readMemories, writeMemoryFile } from "./memory-bridge"

describe("memory agent scope isolation", () => {
  const prevHome = process.env.GYCCODE_MEMORY_HOME
  let home = ""

  beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "gyc-mem-scope-"))
    process.env.GYCCODE_MEMORY_HOME = home
  })

  afterAll(async () => {
    if (prevHome === undefined) delete process.env.GYCCODE_MEMORY_HOME
    else process.env.GYCCODE_MEMORY_HOME = prevHome
    await rm(home, { recursive: true, force: true })
  })

  test("default（无 agentID）读写不受影响", async () => {
    await writeMemoryFile({ key: "k1", value: "default memory" })
    const entries = await readMemories()
    expect(entries.some((e) => e.value.includes("default memory"))).toBe(true)
  })

  test("agentA 写入后只能被 agentA 读取，agentB 看不到", async () => {
    await writeMemoryFile({ key: "a1", value: "agent-a secret" }, true, "agent-a")
    await writeMemoryFile({ key: "b1", value: "agent-b secret" }, true, "agent-b")

    const a = await readMemories("agent-a")
    const b = await readMemories("agent-b")
    const d = await readMemories()

    expect(a.some((e) => e.value.includes("agent-a secret"))).toBe(true)
    expect(b.some((e) => e.value.includes("agent-b secret"))).toBe(true)
    expect(a.every((e) => !e.value.includes("agent-b secret"))).toBe(true)
    expect(b.every((e) => !e.value.includes("agent-a secret"))).toBe(true)
    expect(d.every((e) => !e.value.includes("agent-a secret") && !e.value.includes("agent-b secret"))).toBe(true)
  })

  test("不同 agent 同 key 不互相覆盖", async () => {
    await writeMemoryFile({ key: "shared", value: "value-a" }, false, "agent-x")
    await writeMemoryFile({ key: "shared", value: "value-x" }, false, "agent-y")

    const x = await readMemories("agent-x")
    const y = await readMemories("agent-y")
    expect(x.some((e) => e.key === "shared" && e.value.includes("value-a"))).toBe(true)
    expect(y.some((e) => e.key === "shared" && e.value.includes("value-x"))).toBe(true)
  })
})
