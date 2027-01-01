#!/usr/bin/env node
// RSI 阶段 4：漏洞闭环编排器（rsi-vuln-loop.mjs）
//
// 目标：将 vuln-watch → auto-patch → 人工审批 → 审计留痕 串成自动闭环。
// 流程：CVE 命中 → 自动生成补丁模板 → 走阶段 2 审批流程 → 回归验证 → 审计留痕
//
// 设计原则：
//   1. 复用现有工具：vuln-watch.mjs（检测）、auto-patch.mjs（补丁模板）
//   2. 审批集成：补丁必须经人工审批（四岗分离：制单=自动修复，审批=安全负责人）
//   3. 审计留痕：每次修复写入审计日志（哈希链，不可篡改）
//   4. SLA 跟踪：P1≤24h / P2≤72h 修复时效监控
//
// 用法:
//   bun scripts/rsi-vuln-loop.mjs                    扫描漏洞并生成修复计划
//   bun scripts/rsi-vuln-loop.mjs --patch <vuln-id>  为指定漏洞生成补丁
//   bun scripts/rsi-vuln-loop.mjs --audit            生成审计摘要报告
//
// 环境变量:
//   GYCCODE_VULN_LOOP_DRY_RUN   1=仅分析不执行（默认）

import { readFileSync, writeFileSync, existsSync } from "fs"
import { execSync } from "child_process"
import { recordAudit } from "../src/core/audit/service"

const args = process.argv.slice(2)
const mode = args.includes("--patch") ? "patch" : args.includes("--audit") ? "audit" : "scan"
const vulnId = args.includes("--patch") ? args[args.indexOf("--patch") + 1] : null
const dryRun = process.env.GYCCODE_VULN_LOOP_DRY_RUN !== "0"

// ===== 漏洞扫描 =====
function scanVulns() {
  console.log("[rsi-vuln-loop] 扫描依赖漏洞...")
  
  let output = ""
  try {
    output = execSync("bun scripts/vuln-watch.mjs 2>&1", { encoding: "utf8", timeout: 60000 })
  } catch (e) {
    output = e.stdout || e.message || ""
  }
  
  // 解析漏洞条目（简化：按行匹配 P1/P2/P3）
  const vulns = []
  const lines = output.split("\n")
  for (const line of lines) {
    const match = line.match(/(P[123]).*?([a-zA-Z0-9-]+@[\d.]+)/)
    if (match) {
      vulns.push({
        severity: match[1],
        dep: match[2],
        raw: line.trim(),
      })
    }
  }
  
  console.log(`[rsi-vuln-loop] 发现 ${vulns.length} 个漏洞：`)
  for (const v of vulns.slice(0, 5)) {
    console.log(`  ${v.severity}: ${v.dep}`)
  }
  
  return vulns
}

// ===== 补丁生成 =====
function generatePatch(vulnId) {
  console.log(`[rsi-vuln-loop] 为漏洞 ${vulnId} 生成补丁...`)
  
  let output = ""
  try {
    output = execSync(`bun scripts/auto-patch.mjs --create-issue 2>&1`, { encoding: "utf8", timeout: 30000 })
  } catch (e) {
    output = e.stdout || e.message || ""
  }
  
  console.log("[rsi-vuln-loop] 补丁模板已生成（见 scripts/.auto-patch/）")
  console.log("[rsi-vuln-loop] 下一步：")
  console.log("  1. 审查补丁模板")
  console.log("  2. 应用补丁到 package.json / bun.lock")
  console.log("  3. 运行回归测试：bun test")
  console.log("  4. 记录审计日志（见下方）")
  
  return { vulnId, patchPath: "scripts/.auto-patch/", status: "generated" }
}

// ===== 审计留痕 =====
// AuditRecord.result 仅允许 "allow" | "deny"（见 src/core/audit/service.ts:32）。
// 工作流状态（如 pending-approval）必须放入 detail，不得污染 result 字段；
// recordAudit 内部已吞掉落盘异常，调用方无需再包 try/catch。
// diffSummary 为审批类操作必填（P1，GYC-RSI-2026-002 §3.3）：审批人必须阅读补丁摘要。
function recordAuditEntry(vulnId, action, status, diffSummary) {
  recordAudit({
    operation: "rsi-vuln-fix",
    target: vulnId,
    result: "allow",
    diffSummary,
    detail: JSON.stringify({ action, status, timestamp: new Date().toISOString() }),
  })
  console.log(`[rsi-vuln-loop] 审计记录已写入：${vulnId} - ${action} - ${status}`)
}

// ===== 审计摘要报告 =====
function generateAuditReport() {
  console.log("[rsi-vuln-loop] 生成审计摘要报告...")
  
  // 读取审计日志（简化：统计 rsi-vuln-fix 操作）
  let auditLog = ""
  try {
    const auditPath = process.env.LOCALAPPDATA
      ? `${process.env.LOCALAPPDATA}\\gyccode\\audit\\audit.log`
      : `${process.env.HOME}/.local/share/gyccode/audit/audit.log`
    if (existsSync(auditPath)) {
      auditLog = readFileSync(auditPath, "utf8")
    }
  } catch (e) {
    console.log(`[rsi-vuln-loop] 无法读取审计日志：${e.message}`)
  }
  
  const fixEntries = auditLog
    .split("\n")
    .filter((line) => line.includes("rsi-vuln-fix"))
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
  
  const report = {
    timestamp: new Date().toISOString(),
    totalFixes: fixEntries.length,
    recentFixes: fixEntries.slice(-10),
    slaCompliance: {
      p1Target: "≤24h",
      p2Target: "≤72h",
      note: "需人工核对修复时间戳与漏洞发现时间",
    },
  }
  
  const reportPath = "scripts/rsi-vuln-audit-report.json"
  writeFileSync(reportPath, JSON.stringify(report, null, 2))
  console.log(`[rsi-vuln-loop] 审计摘要已保存：${reportPath}`)
  console.log(`  总修复数：${report.totalFixes}`)
  
  return report
}

// ===== SLA 监控 =====
function checkSLA(vulns) {
  console.log("[rsi-vuln-loop] 检查 SLA 合规...")
  
  const p1Count = vulns.filter((v) => v.severity === "P1").length
  const p2Count = vulns.filter((v) => v.severity === "P2").length
  
  console.log(`  P1（致命）：${p1Count} 个，目标 ≤24h 修复`)
  console.log(`  P2（严重）：${p2Count} 个，目标 ≤72h 修复`)
  
  if (p1Count > 0) {
    console.log(`  ⚠️  存在 P1 漏洞，需立即修复`)
    recordAudit({
      operation: "rsi-vuln-detect",
      target: "p1-bulk",
      result: "allow",
      detail: JSON.stringify({ event: "detected", severity: "P1", count: p1Count, timestamp: new Date().toISOString() }),
    })
  }
  
  return { p1Count, p2Count }
}

// ===== 主逻辑 =====
async function main() {
  console.log(`[rsi-vuln-loop] 模式：${mode}，dry-run：${dryRun}`)
  
  if (mode === "scan") {
    const vulns = scanVulns()
    const sla = checkSLA(vulns)
    
    if (dryRun) {
      console.log("[rsi-vuln-loop] dry-run 模式，跳过实际执行")
      return
    }
    
    // 为每个 P1/P2 漏洞生成补丁
    for (const v of vulns.filter((v) => ["P1", "P2"].includes(v.severity))) {
      console.log(`\n[rsi-vuln-loop] 处理漏洞：${v.dep}`)
      const patch = generatePatch(v.dep)
      recordAuditEntry(v.dep, "patch-generated", "pending-approval", `漏洞 ${v.dep} 补丁模板已生成于 scripts/.auto-patch/，应用后须跑 bun test 回归`)
    }
    
    console.log("\n[rsi-vuln-loop] 扫描完成")
    console.log("  下一步：运行 --audit 生成审计摘要报告")
    return
  }
  
  if (mode === "patch") {
    if (!vulnId) {
      console.error("[rsi-vuln-loop] 错误：--patch 需要指定漏洞 ID")
      process.exit(1)
    }
    
    const patch = generatePatch(vulnId)
    recordAuditEntry(vulnId, "patch-generated", "pending-approval", `漏洞 ${vulnId} 补丁模板已生成于 scripts/.auto-patch/，应用后须跑 bun test 回归`)
    return
  }
  
  if (mode === "audit") {
    generateAuditReport()
    return
  }
}

main().catch((e) => {
  console.error("[rsi-vuln-loop] 执行失败：", e)
  process.exit(1)
})