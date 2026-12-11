// G4 远程环境：登记/列表/移除/终端配置片段
import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { createRemoteEnv } from "./index"

const roots: string[] = []
async function freshRoot() {
  const root = await mkdtemp(path.join(tmpdir(), "gyc-remote-"))
  roots.push(root)
  return root
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("remote-env", () => {
  it("登记后可按名列出", async () => {
    const env = createRemoteEnv(await freshRoot())
    const added = env.add({ name: "staging", url: "https://10.0.0.5:4096", note: "预发" })
    expect(added.ok).toBe(true)
    const list = env.list()
    expect(list).toHaveLength(1)
    expect(list[0]?.name).toBe("staging")
    expect(list[0]?.url).toBe("https://10.0.0.5:4096")
  })

  it("同名登记覆盖而不重复", async () => {
    const env = createRemoteEnv(await freshRoot())
    env.add({ name: "prod", url: "https://a.example.com" })
    env.add({ name: "prod", url: "https://b.example.com" })
    const list = env.list()
    expect(list).toHaveLength(1)
    expect(list[0]?.url).toBe("https://b.example.com")
  })

  it("非法名称与 URL 被拒绝", async () => {
    const env = createRemoteEnv(await freshRoot())
    expect(env.add({ name: "Bad Name", url: "https://x.dev" }).ok).toBe(false)
    expect(env.add({ name: "ok", url: "ftp://x.dev" }).ok).toBe(false)
  })

  it("移除已登记项返回 true，未登记返回 false", async () => {
    const env = createRemoteEnv(await freshRoot())
    env.add({ name: "a", url: "https://a.dev" })
    expect(env.remove("a")).toBe(true)
    expect(env.remove("a")).toBe(false)
    expect(env.list()).toHaveLength(0)
  })

  it("terminalSetup 生成含 URL 的 shell 片段", async () => {
    const env = createRemoteEnv(await freshRoot())
    env.add({ name: "gpu-box", url: "https://gpu.internal:4096" })
    const setup = env.terminalSetup("gpu-box")
    expect(setup.ok).toBe(true)
    expect(setup.snippet).toContain("GYC_REMOTE_GPU_BOX")
    expect(setup.snippet).toContain("gyc attach https://gpu.internal:4096")
    expect(env.terminalSetup("missing").ok).toBe(false)
  })
})
