import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("slsa-provenance", () => {
  it("生成可验证的构建来源证明", () => {
    execSync("bun run scripts/slsa-provenance.mjs", { cwd: REPO, encoding: "utf8" })
    const provDir = join(REPO, "dist/provenance")
    const files = readdirSync(provDir).filter(Boolean)
    expect(files.length).toBeGreaterThan(0)

    const latest = files.sort().pop()!
    const content = readFileSync(join(provDir, latest), "utf8")
    const parsed = JSON.parse(content)

    expect(parsed._type).toBe("https://in-toto.io/Statement/v1")
    expect(parsed.predicateType).toBe("https://slsa.dev/provenance/v1")
    expect(parsed.signature).toBeDefined()
    expect(parsed.predicate.buildId).toBeDefined()
    expect(parsed.predicate.source.revision).toBeDefined()
    expect(parsed.subject[0].hash.sha256).toBeDefined()
  })

  it("私钥文件已生成", () => {
    execSync("bun run scripts/slsa-provenance.mjs", { cwd: REPO, encoding: "utf8" })
    expect(existsSync(join(REPO, "security/signing-key.pem"))).toBe(true)
    expect(existsSync(join(REPO, "security/signing-key.pub"))).toBe(true)
  })
})
