// #9 供应链：zip 源摘要校验（fail-closed）+ git 提交固定
import { describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { installFromSource } from "./install"

async function tempRoot(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "gyc-src-"))
}

describe("installFromSource 来源校验", () => {
  it("摘要格式非法时拒绝", async () => {
    const root = await tempRoot()
    const r = await installFromSource({ source: path.join(root, "x.zip"), root, expectedSha256: "not-a-digest" })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("64 位十六进制")
  })

  it("摘要不一致时拒绝且不落地", async () => {
    const root = await tempRoot()
    const zip = path.join(root, "pkg.zip")
    await fs.writeFile(zip, "payload")
    const r = await installFromSource({
      source: zip,
      root,
      expectedSha256: "0".repeat(64),
    })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("摘要校验失败")
    // 摘要校验发生在 mkdir 之前：不应产生任何插件目录
    const plugins = await fs.readdir(path.join(root, "plugins")).catch(() => [])
    expect(plugins).toHaveLength(0)
  })

  it("压缩包不存在时拒绝", async () => {
    const root = await tempRoot()
    const r = await installFromSource({
      source: path.join(root, "missing.zip"),
      root,
      expectedSha256: "a".repeat(64),
    })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("无法读取压缩包")
  })

  it("摘要一致时通过校验（后续失败来自解压而非校验）", async () => {
    const root = await tempRoot()
    const zip = path.join(root, "pkg.zip")
    const payload = "not-a-real-zip"
    await fs.writeFile(zip, payload)
    const digest = createHash("sha256").update(Buffer.from(payload)).digest("hex")
    const r = await installFromSource({ source: zip, root, expectedSha256: digest })
    expect(r.error ?? "").not.toContain("摘要校验失败")
  })

  it("非 git/zip 源直接拒绝", async () => {
    const root = await tempRoot()
    const r = await installFromSource({ source: "lodash", root })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("不支持的源类型")
  })
})
