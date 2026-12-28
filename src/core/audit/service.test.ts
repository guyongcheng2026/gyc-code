import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// 在导入 service 之前隔离 state 目录，避免污染谷总本机真实审计日志
const tempState = mkdtempSync(join(tmpdir(), "gyc-audit-test-"))
process.env.XDG_STATE_HOME = tempState
const { recordAudit, rotateAuditLog, verifyAuditChain } = await import("./service")
const auditFile = join(tempState, "gyccode", "audit", "audit.log")

afterAll(() => {
  rmSync(tempState, { recursive: true, force: true })
})

test("recordAudit 写入后哈希链校验通过", () => {
  recordAudit({ operation: "shell", target: "echo hi", result: "allow", ts: "2026-12-28T00:00:00.000Z" })
  recordAudit({ operation: "write", target: "a.ts", result: "allow", ts: "2026-12-28T00:01:00.000Z" })
  expect(verifyAuditChain()).toBe(true)
})

test("篡改任意字段后哈希链校验失败", () => {
  const lines = readFileSync(auditFile, "utf8").trim().split("\n")
  const tampered = { ...JSON.parse(lines[0]!), target: "rm -rf /" }
  writeFileSync(auditFile, [JSON.stringify(tampered), ...lines.slice(1)].join("\n") + "\n", "utf8")
  expect(verifyAuditChain()).toBe(false)
})

test("rotateAuditLog 删除过期前缀后重算链，仍可校验通过", () => {
  // 重建一个包含过期与未过期记录的日志
  const oldTs = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString()
  const freshTs = new Date().toISOString()
  writeFileSync(auditFile, "", "utf8")
  recordAudit({ operation: "read", target: "old", result: "allow", ts: oldTs })
  recordAudit({ operation: "shell", target: "fresh", result: "allow", ts: freshTs })
  const removed = rotateAuditLog()
  expect(removed).toBe(1)
  expect(verifyAuditChain()).toBe(true)
  const kept = readFileSync(auditFile, "utf8").trim().split("\n")
  expect(kept).toHaveLength(1)
  expect(JSON.parse(kept[0]!).target).toBe("fresh")
})
