import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("merkle-chain", () => {
  it("生成 Merkle 根哈希，自校验通过", () => {
    // 预置几条审计日志
    const auditLog = join(REPO, "security/audit.log.jsonl")
    writeFileSync(auditLog, JSON.stringify({ type: "登录", user: "a" }) + "\n" + JSON.stringify({ type: "文件读取", user: "b" }) + "\n" + JSON.stringify({ type: "命令执行", user: "c" }) + "\n")

    execSync("bun run audit/merkle-chain.ts", { cwd: REPO, encoding: "utf8" })
    const rootDir = join(REPO, "security/merkle-roots")
    expect(existsSync(rootDir)).toBe(true)
    const files = require("node:fs").readdirSync(rootDir).filter(Boolean)
    expect(files.length).toBeGreaterThan(0)

    const latest = files.sort().pop()!
    const record = JSON.parse(readFileSync(join(rootDir, latest), "utf8"))
    expect(record.entryCount).toBe(3)
    expect(record.merkleRoot).toBeDefined()
    expect(record.merkleRoot.length).toBe(64) // sha256 hex
  })

  it("篡改单条日志后根哈希应变化", () => {
    const auditLog = join(REPO, "security/audit.log.jsonl")
    writeFileSync(auditLog, JSON.stringify({ type: "原始日志", user: "x" }) + "\n")
    execSync("bun run audit/merkle-chain.ts", { cwd: REPO, encoding: "utf8" })
    const rootDir = join(REPO, "security/merkle-roots")
    const files = require("node:fs").readdirSync(rootDir).filter(Boolean)
    const latest = files.sort().pop()!
    const root1 = JSON.parse(readFileSync(join(rootDir, latest), "utf8")).merkleRoot

    // 篡改日志
    writeFileSync(auditLog, JSON.stringify({ type: "篡改日志", user: "x" }) + "\n")
    execSync("bun run audit/merkle-chain.ts", { cwd: REPO, encoding: "utf8" })
    const files2 = require("node:fs").readdirSync(rootDir).filter(Boolean)
    const latest2 = files2.sort().pop()!
    const root2 = JSON.parse(readFileSync(join(rootDir, latest2), "utf8")).merkleRoot

    expect(root1).not.toBe(root2)
  })
})
