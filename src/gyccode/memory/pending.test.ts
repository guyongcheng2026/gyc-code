import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { readMemories } from "./memory-bridge"
import { approvePending, readPending, rejectPending, stagePending, writeApprovalEnabled } from "./pending"

describe("记忆写审批门", () => {
  const prevHome = process.env.GYCCODE_MEMORY_HOME
  const prevApproval = process.env.GYC_MEMORY_WRITE_APPROVAL
  let home = ""

  beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "gyc-pending-"))
    process.env.GYCCODE_MEMORY_HOME = home
  })

  afterAll(async () => {
    if (prevHome === undefined) delete process.env.GYCCODE_MEMORY_HOME
    else process.env.GYCCODE_MEMORY_HOME = prevHome
    if (prevApproval === undefined) delete process.env.GYC_MEMORY_WRITE_APPROVAL
    else process.env.GYC_MEMORY_WRITE_APPROVAL = prevApproval
    await rm(home, { recursive: true, force: true })
  })

  test("开关只认 GYC_MEMORY_WRITE_APPROVAL=1", () => {
    delete process.env.GYC_MEMORY_WRITE_APPROVAL
    expect(writeApprovalEnabled()).toBe(false)
    process.env.GYC_MEMORY_WRITE_APPROVAL = "1"
    expect(writeApprovalEnabled()).toBe(true)
    process.env.GYC_MEMORY_WRITE_APPROVAL = "true"
    expect(writeApprovalEnabled()).toBe(false)
  })

  test("暂存后可读回", async () => {
    const item = await stagePending({ content: "项目用 bun 管理依赖", source: "extraction" })
    expect(item).toBeDefined()
    const items = await readPending()
    expect(items.some((entry) => entry.id === item!.id)).toBe(true)
  })

  test("空内容不暂存", async () => {
    const before = (await readPending()).length
    expect(await stagePending({ content: "   ", source: "extraction" })).toBeUndefined()
    expect((await readPending()).length).toBe(before)
  })

  test("批准后写入记忆并从待审区移除", async () => {
    const item = await stagePending({ content: "批准测试内容", source: "delegation" })
    expect(item).toBeDefined()
    const ok = await approvePending(item!.id)
    expect(ok).toBe(true)
    const items = await readPending()
    expect(items.some((entry) => entry.id === item!.id)).toBe(false)
    const memories = await readMemories()
    expect(memories.some((memory) => memory.value.includes("批准测试内容"))).toBe(true)
  })

  test("丢弃后从待审区移除且不写记忆", async () => {
    const item = await stagePending({ content: "丢弃测试内容", source: "extraction" })
    const ok = await rejectPending(item!.id)
    expect(ok).toBe(true)
    const memories = await readMemories()
    expect(memories.some((memory) => memory.value.includes("丢弃测试内容"))).toBe(false)
  })

  test("不存在的 id 返回 false", async () => {
    expect(await approvePending("nope")).toBe(false)
    expect(await rejectPending("nope")).toBe(false)
  })
})
