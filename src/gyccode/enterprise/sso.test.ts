// P2-7 企业 SSO：配置校验与邮箱域放行
import { describe, expect, it } from "bun:test"
import { isEmailAllowed, validateSsoConfig } from "./sso"

describe("validateSsoConfig", () => {
  it("合法配置通过", () => {
    expect(
      validateSsoConfig({ provider: "entra-id", tenantId: "contoso", allowedDomains: ["corp.example.com"] }),
    ).toEqual({ ok: true })
  })

  it("缺 tenantId 报错（workforce / entra）", () => {
    const r = validateSsoConfig({ provider: "workforce-identity" })
    expect(r.ok).toBe(false)
    expect((r as { errors?: string[] }).errors?.join()).toContain("tenantId")
  })

  it("google 不强制 tenantId", () => {
    expect(validateSsoConfig({ provider: "google" })).toEqual({ ok: true })
  })

  it("非法域与未知 provider 全部报出", () => {
    const r = validateSsoConfig({
      provider: "unknown" as never,
      allowedDomains: ["not a domain"],
    })
    expect(r.ok).toBe(false)
    expect((r as { errors?: string[] }).errors?.length).toBe(2)
  })
})

describe("isEmailAllowed", () => {
  it("未配置域时放行", () => {
    expect(isEmailAllowed({ provider: "google" }, "any@any.com")).toBe(true)
  })

  it("按域精确匹配（大小写不敏感）", () => {
    const config = { provider: "entra-id" as const, allowedDomains: ["Corp.Example.com"] }
    expect(isEmailAllowed(config, "a@corp.example.com")).toBe(true)
    expect(isEmailAllowed(config, "a@other.com")).toBe(false)
  })

  it("非法邮箱拒绝", () => {
    expect(isEmailAllowed({ provider: "google", allowedDomains: ["x.com"] }, "no-at")).toBe(false)
  })
})
