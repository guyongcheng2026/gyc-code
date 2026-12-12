// 等保 8.1.4.3：审计留存 180 天 + 归档清理语句
import { describe, expect, it } from "bun:test"
import { AUDIT_RETENTION_MS, auditRetentionCutoff } from "./error-audit"
import { buildAuditArchiveJsonl, ERROR_AUDIT_PRUNE_STATEMENT } from "./error-audit-table"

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

describe("审计归档导出", () => {
  it("导出为 JSONL，空集合返回空串", () => {
    expect(buildAuditArchiveJsonl([])).toBe("")
    const text = buildAuditArchiveJsonl([
      { id: "a", scope: "webhook" },
      { id: "b", scope: "tool" },
    ])
    const lines = text.trim().split("\n")
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!).id).toBe("a")
    expect(JSON.parse(lines[1]!).scope).toBe("tool")
  })
})
