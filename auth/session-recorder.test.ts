import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("session-recorder", () => {
  it("特权会话录制：仅记录特权操作，非特权操作被过滤", () => {
    execSync("bun run auth/session-recorder.ts", { cwd: REPO, encoding: "utf8" })
    const sessionDir = join(REPO, "audit/sessions")
    expect(existsSync(sessionDir)).toBe(true)
    const s1 = JSON.parse(readFileSync(join(sessionDir, "test-session-001.jsonl"), "utf8").split("\n").filter(Boolean)[0])
    expect(s1.opType).toBe("资金转出")
    expect(s1.command).toBe("transfer 1000 to account_b")
  })

  it("会话列表可回放", () => {
    execSync("bun run auth/session-recorder.ts", { cwd: REPO, encoding: "utf8" })
    const sessionDir = join(REPO, "audit/sessions")
    const files = require("node:fs").readdirSync(sessionDir).filter(Boolean)
    expect(files.length).toBeGreaterThan(0)
    for (const f of files) {
      const content = readFileSync(join(sessionDir, f), "utf8").split("\n").filter(Boolean)
      for (const line of content) {
        const entry = JSON.parse(line)
        expect(entry.ts).toBeDefined()
        expect(entry.opType).toBeDefined()
        expect(entry.command).toBeDefined()
        expect(entry.result).toBeDefined()
      }
    }
  })
})
