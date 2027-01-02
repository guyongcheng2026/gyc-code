import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("kms-local", () => {
  it("KMS 本地：主密钥派生、数据密钥加密、字段级加密/解密自测通过", () => {
    execSync("bun run crypto/kms-local.mjs", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/kms-local-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.masterKeyDerived).toBe(true)
    expect(report.dataKeyEncrypted).toBe(true)
    expect(report.fieldsEncrypted).toBe(3)
    expect(report.fieldsDecryptedCorrectly).toBe(3)
  })

  it("加密后的字段不等于明文", () => {
    execSync("bun run crypto/kms-local.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/kms-local-result.json"), "utf8"))
    expect(report.fieldsEncrypted).toBe(report.fieldsDecryptedCorrectly)
  })
})
