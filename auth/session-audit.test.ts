import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("session-audit", () => {
  it("会话审计：特权会话事件全程录制，支持回放", () => {
    execSync("bun run auth/session-audit.ts", { cwd: REPO, encoding: "utf8" })
    const sessionDir = join(REPO, "security/session-audit")
    expect(existsSync(sessionDir)).toBe(true)
    const s1 = JSON.parse(readFileSync(join(sessionDir, "sess-001.jsonl"), "utf8").split("\n").filter(Boolean)[0])
    expect(s1.eventType).toBe("会话创建")
    expect(s1.userId).toBe("admin")
  })

  it("会话事件包含时间戳、事件类型、用户ID", () => {
    execSync("bun run auth/session-audit.ts", { cwd: REPO, encoding: "utf8" })
    const events = JSON.parse(readFileSync(join(REPO, "security/session-audit/sess-001.jsonl"), "utf8").split("\n").filter(Boolean)[0])
    expect(events.ts).toBeDefined()
    expect(events.eventType).toBeDefined()
    expect(events.userId).toBeDefined()
  })
})
