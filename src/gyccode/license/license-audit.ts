// License 授权事件审计：将激活、续期、过期、功能拒绝等事件落库，
// 复用现有 error_audit 表（已有 level 列 + idx_error_audit_level_time 索引，
// src/core/session/sql.ts:258,265），满足等保审计留痕。
import { dispatchErrorAudit } from "@core/observability/error-audit"

export function auditLicenseEvent(event: string, detail?: string): void {
  dispatchErrorAudit({
    scope: "license",
    message: `license:${event}`,
    fields: { event, detail },
    level: event === "valid" ? "info" : "warn",
  })
}
