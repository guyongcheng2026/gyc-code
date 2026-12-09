import { describe, it, expect } from "bun:test"
import { make } from "./skill-store"
import { skillsRoot } from "./paths"

function newStore(root: string) {
  return make(root)
}

describe("skill version & trust rating", () => {
  const root = skillsRoot("version-trust-test")

  it("create 初始化 version=0.1.0、source=agent、trustScore=0", async () => {
    const store = newStore(root)
    await store.create({
      name: "vt-create",
      description: "a",
      body: "body",
      sessionId: "s1",
    })
    const info = await store.read("vt-create")
    expect(info?.version).toBe("0.1.0")
    expect(info?.source).toBe("agent")
    expect(info?.trustScore).toBe(0)
  })

  it("patch 不自动 bump version，仅 bump patchCount（先 read 再 patch）", async () => {
    const store = newStore(root)
    await store.create({
      name: "vt-patch",
      description: "a",
      body: "body",
      sessionId: "s1",
    })
    await store.read("vt-patch") // 满足 read-before-write
    await store.patch({ name: "vt-patch", description: "b", sessionId: "s2" })
    const info = await store.read("vt-patch")
    expect(info?.version).toBe("0.1.0")
  })

  it("setTrust 可设置 trustScore，read 能读出", async () => {
    const store = newStore(root)
    await store.create({
      name: "vt-trust",
      description: "a",
      body: "body",
      sessionId: "s1",
    })
    await store.read("vt-trust")
    const r = await store.setTrust({ name: "vt-trust", score: 80, sessionId: "s2" })
    expect(r.ok).toBe(true)
    const info = await store.read("vt-trust")
    expect(info?.trustScore).toBe(80)
  })

  it("read 缺失 version 的老技能不报错，version 为 undefined", async () => {
    const store = newStore(root)
    const { skillDir, skillFile } = await import("./paths")
    const { mkdir, writeFile } = await import("fs/promises")
    await mkdir(skillDir(root, "vt-legacy"), { recursive: true })
    const file = skillFile(root, "vt-legacy")
    await writeFile(file, "---\nname: vt-legacy\ndescription: old\n---\nold body\n", "utf-8")
    const info = await store.read("vt-legacy")
    expect(info?.version).toBeUndefined()
    expect(info?.description).toBe("old")
  })
})
