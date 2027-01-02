import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { readdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("build-sign-verify", () => {
  it("生成可验证的构建产物签名", () => {
    execSync("bun run scripts/build-sign-verify.mjs", { cwd: REPO, encoding: "utf8" })
    const sigDir = join(REPO, "dist/signatures")
    const files = readdirSync(sigDir).filter(Boolean)
    expect(files.length).toBeGreaterThan(0)

    const sigContent = readFileSync(join(sigDir, "dist-manifest.sig"), "utf8")
    expect(sigContent).toBeDefined()
    expect(sigContent.length).toBeGreaterThan(0)

    const manifestContent = readFileSync(join(sigDir, "dist-manifest.json"), "utf8")
    const manifest = JSON.parse(manifestContent)
    expect(Object.keys(manifest).length).toBeGreaterThan(0)
  })

  it("私钥文件已生成", () => {
    execSync("bun run scripts/build-sign-verify.mjs", { cwd: REPO, encoding: "utf8" })
    expect(existsSync(join(REPO, "security/build-sign-key.pem"))).toBe(true)
    expect(existsSync(join(REPO, "security/build-sign-key.pub"))).toBe(true)
  })
})
