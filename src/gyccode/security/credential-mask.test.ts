// P2-5 凭据 mask：哨兵替换 / 长密钥优先 / 残留自检 / 三种策略
import { describe, expect, it } from "bun:test"
import { applyCredentialPolicy, containsSecret, maskSecrets, sentinel, sm4Decrypt, sm4Encrypt } from "./credential-mask"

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

describe("sm4 加密完整性（P2-2）", () => {
  it("往返解密一致，篡改密文后拒绝", () => {
    // Bun 的 node:crypto 未实现 SM4（Unknown cipher: sm4），该用例在无 SM4 运行时跳过。
    const supported = (() => {
      try {
        require("node:crypto").createCipheriv("sm4", Buffer.alloc(16), Buffer.alloc(16))
        return true
      } catch {
        return false
      }
    })()
    if (!supported) return
    const prev = process.env.GYCCODE_SM4_KEY
    process.env.GYCCODE_SM4_KEY = "0123456789abcdef0123456789abcdef"
    try {
      const cipher = sm4Encrypt("secret-value")
      expect(sm4Decrypt(cipher)).toBe("secret-value")
      const raw = Buffer.from(cipher, "base64")
      raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 0xff
      expect(() => sm4Decrypt(raw.toString("base64"))).toThrow(/完整性/)
    } finally {
      if (prev === undefined) delete process.env.GYCCODE_SM4_KEY
      else process.env.GYCCODE_SM4_KEY = prev
    }
  })
})
