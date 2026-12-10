import { describe, it, expect } from "bun:test"
import { platform } from "node:process"
import { protectSecret, unprotectSecret, DPAPI_PREFIX, FALLBACK_PREFIX } from "./dpapi"

// DPAPI 原生路径仅 win32 可用（其他平台走 fallback.v1，见 dpapi.ts load()）
const win32Only = platform === "win32" ? it : it.skip

describe("dpapi credential encryption", () => {
  it("round-trips a secret through protect/unprotect", () => {
    const secret = "sk-test-12345-very-secret"
    const protected_ = protectSecret(secret)
    expect(protected_).not.toBe(secret)
    expect(
      protected_.startsWith(DPAPI_PREFIX) || protected_.startsWith(FALLBACK_PREFIX)
    ).toBe(true)
    expect(unprotectSecret(protected_)).toBe(secret)
  })

  it("already-protected value is returned as-is (no double-wrap)", () => {
    const protected_ = protectSecret("secret")
    expect(protectSecret(protected_)).toBe(protected_)
  })

  it("unprotected plaintext passes through unprotectSecret unchanged", () => {
    expect(unprotectSecret("plaintext-no-prefix")).toBe("plaintext-no-prefix")
  })

  // 行为锁定：GCM/DPAPI 每次加密使用随机 IV，同明文两次密文必不同
  win32Only("same plaintext encrypts to different ciphertext (random IV)", () => {
    expect(protectSecret("same-plaintext")).not.toBe(protectSecret("same-plaintext"))
  })

  // 行为锁定：密文被篡改时 unprotect 必须抛错（GCM auth tag 校验），
  // 绝不能把坏密文原样当明文返回——那会把它当作 API key 上送给 provider
  win32Only("tampered dpapi.v1 ciphertext throws on decrypt", () => {
    const cipher = protectSecret("tamper-target")
    expect(cipher.startsWith(DPAPI_PREFIX)).toBe(true)
    const payload = cipher.slice(DPAPI_PREFIX.length)
    const flipped = (payload[0] === "A" ? "B" : "A") + payload.slice(1)
    expect(() => unprotectSecret(DPAPI_PREFIX + flipped)).toThrow()
  })
})
