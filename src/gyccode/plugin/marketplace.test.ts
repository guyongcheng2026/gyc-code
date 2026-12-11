// F4 市场包完整性校验：sha256 强校验（fail-closed）+ 签名标记
import { describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { verifyPackage } from "./marketplace"

const bytes = new TextEncoder().encode("plugin-tarball-content")
const digest = createHash("sha256").update(bytes).digest("hex")

describe("marketplace verifyPackage", () => {
  it("摘要一致时通过", () => {
    const r = verifyPackage(bytes, { sha256: digest, signature: "sig" })
    expect(r.ok).toBe(true)
    expect(r.signed).toBe(true)
  })

  it("摘要不一致时拒绝（fail-closed）", () => {
    const r = verifyPackage(bytes, { sha256: "0".repeat(64) })
    expect(r.ok).toBe(false)
    expect(r.signed).toBe(false)
  })

  it("摘要大小写不敏感", () => {
    const r = verifyPackage(bytes, { sha256: digest.toUpperCase() })
    expect(r.ok).toBe(true)
  })

  it("未提供摘要时放行（向后兼容），并如实上报未签名", () => {
    const r = verifyPackage(bytes, {})
    expect(r.ok).toBe(true)
    expect(r.signed).toBe(false)
  })

  it("仅带签名时放行并标记 signed", () => {
    const r = verifyPackage(bytes, { signature: "sig-1" })
    expect(r.ok).toBe(true)
    expect(r.signed).toBe(true)
  })
})
