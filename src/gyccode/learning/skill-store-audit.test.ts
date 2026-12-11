// F1 技能读写审计：读取技能正文必须入账（append-only 账本追加 read 事件）
import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { readLedger } from "./ledger"
import { make } from "./skill-store"

const roots: string[] = []

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "gyc-audit-"))
  roots.push(root)
  return root
}

afterEach(async () => {
  const pending = roots.splice(0)
  await Promise.all(pending.map((root) => rm(root, { recursive: true, force: true })))
})

describe("技能读写审计", () => {
  it("读取技能正文后账本追加 read 事件", async () => {
    const root = await freshRoot()
    const store = make(root)
    // 技能名须满足 kebab-case 且避开 fix/debug/audit 等禁用前缀
    const created = await store.create({
      name: "read-audit",
      description: "审计测试技能",
      body: "步骤：验证读取入账。",
      sessionId: "s1",
    })
    expect(created.ok).toBe(true)

    const info = await store.read("read-audit")
    expect(info?.name).toBe("read-audit")

    const entries = await readLedger(root)
    expect(entries.some((e) => e.action === "read" && e.skill === "read-audit")).toBe(true)
  })

  it("读取不存在的技能不产生 read 事件", async () => {
    const root = await freshRoot()
    const store = make(root)
    expect(await store.read("missing-skill")).toBeUndefined()
    const entries = await readLedger(root)
    expect(entries.some((e) => e.action === "read")).toBe(false)
  })
})
