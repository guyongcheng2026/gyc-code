// P2-2 跨会话消息总线：发送 / 收件 / 未读 / 标记已读 / 跨实例共享 / 非法 id
import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { createSessionBus } from "./message-bus"

const roots: string[] = []
async function fresh() {
  const root = await mkdtemp(path.join(tmpdir(), "gyc-bus-"))
  roots.push(root)
  return root
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })))
})

describe("session bus", () => {
  it("发送后可读，跨实例共享（不同进程视角）", async () => {
    const root = await fresh()
    const a = createSessionBus(root)
    const b = createSessionBus(root)
    a.send({ from: "s1", to: "s2", content: "改完登录模块了" })
    const inbox = b.inbox("s2")
    expect(inbox).toHaveLength(1)
    expect(inbox[0]?.from).toBe("s1")
    expect(inbox[0]?.content).toBe("改完登录模块了")
  })

  it("listAgents 列出有收件箱的会话", async () => {
    const root = await fresh()
    const bus = createSessionBus(root)
    bus.send({ from: "s1", to: "s2", content: "hi" })
    bus.send({ from: "s1", to: "s3", content: "hi" })
    expect(bus.listAgents()).toEqual(["s2", "s3"])
  })

  it("unreadOnly 过滤已读消息", async () => {
    const root = await fresh()
    const bus = createSessionBus(root)
    const m1 = bus.send({ from: "s1", to: "s2", content: "a" })
    bus.send({ from: "s1", to: "s2", content: "b" })
    expect(bus.markRead("s2", [m1.id])).toBe(1)
    expect(bus.inbox("s2", { unreadOnly: true })).toHaveLength(1)
    expect(bus.inbox("s2")).toHaveLength(2)
  })

  it("重复标记已读不重复计数", async () => {
    const root = await fresh()
    const bus = createSessionBus(root)
    const m = bus.send({ from: "a", to: "b", content: "x" })
    expect(bus.markRead("b", [m.id])).toBe(1)
    expect(bus.markRead("b", [m.id])).toBe(0)
  })

  it("非法会话 id 被拒绝（防路径注入）", async () => {
    const root = await fresh()
    const bus = createSessionBus(root)
    expect(() => bus.send({ from: "../evil", to: "b", content: "x" })).toThrow()
    expect(() => bus.inbox("a/b")).toThrow()
  })

  it("空收件箱返回空数组", async () => {
    const bus = createSessionBus(await fresh())
    expect(bus.inbox("nobody")).toEqual([])
    expect(bus.listAgents()).toEqual([])
  })
})
