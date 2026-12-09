import { describe, it, expect } from "bun:test"
import { protectSecret, unprotectSecret, DPAPI_PREFIX, FALLBACK_PREFIX } from "./dpapi"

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
})
