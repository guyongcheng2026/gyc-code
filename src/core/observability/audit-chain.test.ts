// 等保 8.1.4.3 d：审计哈希链——确定性 + 篡改可检出
import { describe, expect, it } from "bun:test"
import { AUDIT_CHAIN_SEED, auditEntryHash } from "./error-audit"

const base = {
  prevHash: AUDIT_CHAIN_SEED,
  id: "a-1",
  scope: "webhook",
  message: "task=test exit=0",
  level: "info",
  timeCreated: 1_700_000_000_000,
}

describe("审计哈希链", () => {
  it("同输入摘要确定，链首哨兵为空串", () => {
    expect(AUDIT_CHAIN_SEED).toBe("")
    expect(auditEntryHash(base)).toBe(auditEntryHash({ ...base }))
    expect(auditEntryHash(base)).toMatch(/^[0-9a-f]{64}$/)
  })

  it("任一字段被改写都会改变摘要（篡改可检出）", () => {
    const original = auditEntryHash(base)
    expect(auditEntryHash({ ...base, message: "task=test exit=1" })).not.toBe(original)
    expect(auditEntryHash({ ...base, scope: "tool" })).not.toBe(original)
    expect(auditEntryHash({ ...base, level: "error" })).not.toBe(original)
    expect(auditEntryHash({ ...base, timeCreated: base.timeCreated + 1 })).not.toBe(original)
    expect(auditEntryHash({ ...base, prevHash: "deadbeef" })).not.toBe(original)
  })

  it("链式串联：后一条摘要依赖前一条", () => {
    const first = auditEntryHash(base)
    const second = auditEntryHash({ ...base, id: "a-2", prevHash: first, timeCreated: base.timeCreated + 1 })
    const forged = auditEntryHash({ ...base, id: "a-2", prevHash: "0".repeat(64), timeCreated: base.timeCreated + 1 })
    expect(second).not.toBe(forged)
  })
})
