// TOTP 双因素：Base32 编解码 / HOTP 确定性 / 窗口校验 / 错误码拒绝
import { describe, expect, it } from "bun:test"
import { base32Decode, generateTotpSecret, hotp, verifyTotp } from "./totp"

const SECRET = "JBSWY3DPEHPK3PXP"
const NOW = 1_700_000_000_000

describe("base32Decode", () => {
  it("解码常见密钥为非空字节", () => {
    expect(base32Decode(SECRET).length).toBeGreaterThan(0)
  })

  it("忽略分隔符与非法字符", () => {
    expect(base32Decode("jbswy3dp ehpk3pxp!!").length).toBe(base32Decode(SECRET).length)
  })
})

describe("hotp", () => {
  it("同一密钥与计数器输出确定性 6 位码", () => {
    const secret = base32Decode(SECRET)
    const a = hotp(secret, 42)
    const b = hotp(secret, 42)
    expect(a).toBe(b)
    expect(a).toMatch(/^\d{6}$/)
  })

  it("不同计数器输出不同码", () => {
    const secret = base32Decode(SECRET)
    expect(hotp(secret, 42)).not.toBe(hotp(secret, 43))
  })
})

describe("verifyTotp", () => {
  it("当前时间步的码通过", () => {
    const code = hotp(base32Decode(SECRET), Math.floor(NOW / 30_000))
    expect(verifyTotp(SECRET, code, NOW)).toBe(true)
  })

  it("允许 ±1 步时钟漂移", () => {
    const counter = Math.floor(NOW / 30_000)
    expect(verifyTotp(SECRET, hotp(base32Decode(SECRET), counter - 1), NOW)).toBe(true)
    expect(verifyTotp(SECRET, hotp(base32Decode(SECRET), counter + 1), NOW)).toBe(true)
    expect(verifyTotp(SECRET, hotp(base32Decode(SECRET), counter + 3), NOW)).toBe(false)
  })

  it("错误码与非法格式拒绝", () => {
    expect(verifyTotp(SECRET, "000000", NOW)).toBe(false)
    expect(verifyTotp(SECRET, "abcdef", NOW)).toBe(false)
    expect(verifyTotp(SECRET, "12345", NOW)).toBe(false)
    expect(verifyTotp("", "123456", NOW)).toBe(false)
  })
})

describe("generateTotpSecret", () => {
  it("生成可用 Base32 密钥且可校验自身码", () => {
    const secret = generateTotpSecret()
    expect(secret).toMatch(/^[A-Z2-7]+$/)
    const code = hotp(base32Decode(secret), Math.floor(NOW / 30_000))
    expect(verifyTotp(secret, code, NOW)).toBe(true)
  })
})
