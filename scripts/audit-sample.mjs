// 每月审计抽查（7.5-P1）
//
// 用法:
//   bun scripts/audit-sample.mjs              抽查审计日志，输出异常告警
//
// 对审计日志进行抽样检查，发现异常模式时告警：
//   - 哈希链完整性（防篡改）
//   - 短时间内大量拒绝（可能的爆破/探测）
//   - 敏感操作集中（可能的权限滥用）
//   - 非工作小时敏感操作（可能的未授权夜间操作）
import { readFileSync, existsSync } from "fs"
import { join } from "path"
import { Path } from "../src/core/global"
import { verifyAuditChain } from "../src/core/audit/service"

const AUDIT_LOG = join(Path.state, "audit", "audit.log")

const SENSITIVE_OPS = new Set(["shell", "write", "edit", "apply_patch", "webfetch", "delete"])
const WORK_HOURS_START = 8
const WORK_HOURS_END = 22

function loadRecords() {
  if (!existsSync(AUDIT_LOG)) return []
  const text = readFileSync(AUDIT_LOG, "utf8")
  const records = []
  for (const line of text.trim().split("\n").filter(Boolean)) {
    try {
      records.push(JSON.parse(line))
    } catch {
      throw new Error("审计日志存在无法解析的 JSON 行，疑似被截断或篡改")
    }
  }
  return records
}

function isOutsideWorkHours(ts) {
  const h = new Date(ts).getHours()
  return h < WORK_HOURS_START || h >= WORK_HOURS_END
}

function main() {
  const records = loadRecords()
  const alerts = []

  // 1. 哈希链完整性
  const chainOk = verifyAuditChain()
  if (!chainOk) {
    alerts.push("[CRITICAL] Audit log hash chain integrity failed, possible tampering")
  }

  // 2. Short-term high volume of denials (sliding window 10 min, >20 denials alert)
  const tenMinutesAgo = Date.now() - 10 * 60 * 1000
  const denials = records.filter((r) => r.result === "deny" && new Date(r.ts).getTime() >= tenMinutesAgo)
  if (denials.length > 20) {
    alerts.push(`[HIGH] Too many denials in 10min: ${denials.length}, possible permission brute-force or probing`)
  }

  // 3. Sensitive operations concentrated (>50 sensitive ops alert)
  const sensitiveOps = records.filter((r) => SENSITIVE_OPS.has(r.operation))
  if (sensitiveOps.length > 50) {
    alerts.push(`[HIGH] Too many sensitive operations: ${sensitiveOps.length}, review for permission abuse`)
  }

  // 4. Off-hours sensitive operations
  const offHourSensitive = sensitiveOps.filter((r) => isOutsideWorkHours(r.ts))
  if (offHourSensitive.length > 0) {
    alerts.push(`[HIGH] Off-hours sensitive operations: ${offHourSensitive.length}, review for unauthorized night access`)
  }

  if (alerts.length > 0) {
    console.error("[audit-sample] Audit sampling found anomalies:")
    for (const a of alerts) console.error(`  ${a}`)
    process.exit(1)
  }
  console.log(`[audit-sample] Audit sampling passed: ${records.length} records, no anomalies.`)
}

try {
  main()
} catch (err) {
  console.error("[audit-sample] 执行失败：", err?.message ?? err)
  process.exit(1)
}
