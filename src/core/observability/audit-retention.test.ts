// 等保 8.1.4.3：审计留存 180 天 + 归档清理语句
import { describe, expect, it } from "bun:test"
import { AUDIT_RETENTION_MS, auditRetentionCutoff } from "./error-audit"
import { ERROR_AUDIT_PRUNE_STATEMENT } from "./error-audit-table"

const DAY = 24 * 60 * 60 * 1000

describe("审计留存策略", () => {
  it("留存期不少于 6 个月（180 天）", () => {
    expect(AUDIT_RETENTION_MS).toBeGreaterThanOrEqual(180 * DAY)
  })

  it("截止时间 = now - 留存期", () => {
    const now = 1_700_000_000_000
    expect(auditRetentionCutoff(now)).toBe(now - AUDIT_RETENTION_MS)
  })

  it("归档清理语句只删除超期记录", () => {
    expect(ERROR_AUDIT_PRUNE_STATEMENT).toContain("DELETE FROM")
    expect(ERROR_AUDIT_PRUNE_STATEMENT).toContain("time_created < ?")
  })
})
