import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"

import { uninstallPlugin } from "./install"

const root = path.join(os.tmpdir(), `gyc-uninstall-${Date.now()}-${Math.random().toString(36).slice(2)}`)

async function setup(name: string, body: string) {
  const proj = path.join(root, name)
  const dir = path.join(proj, ".gyccode")
  await fs.mkdir(dir, { recursive: true })
  const cfg = path.join(dir, "gyccode.jsonc")
  await fs.writeFile(cfg, body, "utf8")
  return { proj, cfg }
}

describe("plugin uninstall", () => {
  test("按包名移除条目，保留其余插件", async () => {
    const { proj, cfg } = await setup(
      "p1",
      JSON.stringify({ plugin: ["foo@1.0.0", "bar"] }, null, 2),
    )
    const result = await uninstallPlugin({ spec: "foo", worktree: proj, directory: proj })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.removed).toBe(1)
      expect(result.file).toBe(cfg)
    }
    const text = await fs.readFile(cfg, "utf8")
    expect(text).not.toContain("foo@1.0.0")
    expect(text).toContain("bar")
  })

  test("数组形式条目按包名移除", async () => {
    const { proj, cfg } = await setup(
      "p2",
      JSON.stringify({ plugin: [["alpha", { opt: 1 }], "beta"] }, null, 2),
    )
    const result = await uninstallPlugin({ spec: "alpha", worktree: proj, directory: proj })
    expect(result.ok).toBe(true)
    const text = await fs.readFile(cfg, "utf8")
    expect(text).not.toContain("alpha")
    expect(text).toContain("beta")
  })

  test("未注册的插件返回 not_found 且不改动配置", async () => {
    const { proj, cfg } = await setup("p3", JSON.stringify({ plugin: ["bar"] }, null, 2))
    const before = await fs.readFile(cfg, "utf8")
    const result = await uninstallPlugin({ spec: "missing", worktree: proj, directory: proj })
    expect(result.ok).toBe(false)
    expect((result as { code?: string }).code).toBe("not_found")
    expect(await fs.readFile(cfg, "utf8")).toBe(before)
  })

  test("配置文件不存在时返回 not_found", async () => {
    const proj = path.join(root, "p4")
    await fs.mkdir(proj, { recursive: true })
    const result = await uninstallPlugin({ spec: "foo", worktree: proj, directory: proj })
    expect(result.ok).toBe(false)
  })
})
