// P2-5 凭据 mask：哨兵替换 / 长密钥优先 / 残留自检 / 三种策略
import { describe, expect, it } from "bun:test"
import { applyCredentialPolicy, containsSecret, maskSecrets, sentinel } from "./credential-mask"

const KEY = "sk-live-abcdef123456"

describe("maskSecrets", () => {
  it("替换为带长度的哨兵", () => {
    const out = maskSecrets(`token=${KEY}`, [KEY])
    expect(out).toBe(`token=${sentinel(KEY)}`)
    expect(out).not.toContain(KEY)
    expect(out).toContain(`REDACTED:${KEY.length}`)
  })

  it("长密钥优先，短密钥不切碎长密钥", () => {
    const short = "abcdef12"
    const long = "abcdef12-long-suffix"
    const out = maskSecrets(`v=${long}`, [short, long])
    expect(out).toBe(`v=${sentinel(long)}`)
  })

  it("忽略过短（<4）与重复密钥", () => {
    const out = maskSecrets("abc xyz", ["abc", "abc", "xy"])
    expect(out).toBe("abc xyz")
  })
})

describe("containsSecret", () => {
  it("mask 后自检为 false", () => {
    const masked = maskSecrets(`k=${KEY}`, [KEY])
    expect(containsSecret(masked, [KEY])).toBe(false)
    expect(containsSecret(`k=${KEY}`, [KEY])).toBe(true)
  })
})

describe("applyCredentialPolicy", () => {
  it("mask 策略返回遮蔽内容", () => {
    const r = applyCredentialPolicy(KEY, [KEY], "mask")
    expect(r.ok).toBe(true)
    expect(r.content).not.toContain(KEY)
  })
  it("allow 原样、deny 拒绝", () => {
    expect(applyCredentialPolicy(KEY, [KEY], "allow")).toEqual({ ok: true, content: KEY })
    expect(applyCredentialPolicy(KEY, [KEY], "deny").ok).toBe(false)
  })
})
