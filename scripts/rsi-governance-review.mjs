#!/usr/bin/env node
// RSI 阶段 4：季度治理复盘脚本（rsi-governance-review.mjs）
//
// 目标：轻量级季度治理复盘，替代「治理委员会」组织空转。
// 输出：RSI 自改进日志摘要、安全事件统计、品牌合规检查、极简主义检查。
//
// 用法:
//   bun scripts/rsi-governance-review.mjs           生成本季度复盘报告
//   bun scripts/rsi-governance-review.mjs --json    输出 JSON 格式（供 CI 集成）
//
// 环境变量:
//   GYCCODE_GOVERNANCE_QUARTER   季度标识（默认自动计算，如 2026-Q4）

import { readFileSync, writeFileSync, existsSync, readdirSync } from "fs"
import { join } from "path"
import { execSync } from "child_process"

const args = process.argv.slice(2)
const jsonOutput = args.includes("--json")
const quarter = process.env.GYCCODE_GOVERNANCE_QUARTER || autoDetectQuarter()

// ===== 工具函数 =====
function autoDetectQuarter() {
  const now = new Date()
  const q = Math.floor(now.getMonth() / 3) + 1
  return `${now.getFullYear()}-Q${q}`
}

function run(cmd) {
  try {
    return execSync(cmd, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 30000 }).trim()
  } catch (e) {
    return e.stdout || e.message || ""
  }
}

// ===== 1. RSI 自改进日志摘要 =====
function collectRSILogSummary() {
  console.log("[rsi-governance] 收集 RSI 自改进日志...")
  
  const summary = {
    promptOptimizations: 0,
    refactorings: 0,
    canaryDrills: 0,
    vulnFixes: 0,
  }
  
  // 检查提示词优化报告
  const promptReport = "scripts/rsi-prompt-optimize-report.json"
  if (existsSync(promptReport)) {
    try {
      const report = JSON.parse(readFileSync(promptReport, "utf8"))
      summary.promptOptimizations = 1
      summary.lastPromptOptimization = report.timestamp
    } catch {}
  }
  
  // 检查重构审批报告
  const refactorReport = "scripts/rsi-refactor-approval-report.json"
  if (existsSync(refactorReport)) {
    try {
      summary.refactorings = 1
    } catch {}
  }
  
  // 检查金丝雀演练报告
  const canaryReport = "scripts/rsi-canary-drill-report.json"
  if (existsSync(canaryReport)) {
    try {
      summary.canaryDrills = 1
    } catch {}
  }
  
  // 检查漏洞修复审计
  const vulnReport = "scripts/rsi-vuln-audit-report.json"
  if (existsSync(vulnReport)) {
    try {
      const report = JSON.parse(readFileSync(vulnReport, "utf8"))
      summary.vulnFixes = report.totalFixes || 0
    } catch {}
  }
  
  console.log(`  提示词优化：${summary.promptOptimizations} 次`)
  console.log(`  代码重构：${summary.refactorings} 次`)
  console.log(`  金丝雀演练：${summary.canaryDrills} 次`)
  console.log(`  漏洞修复：${summary.vulnFixes} 次`)
  
  return summary
}

// ===== 2. 安全事件统计 =====
function collectSecurityEvents() {
  console.log("[rsi-governance] 收集安全事件统计...")
  
  // 读取审计日志，统计本季度安全相关操作
  let auditLog = ""
  try {
    const auditPath = process.env.LOCALAPPDATA
      ? `${process.env.LOCALAPPDATA}\\gyccode\\audit\\audit.log`
      : `${process.env.HOME}/.local/share/gyccode/audit/audit.log`
    if (existsSync(auditPath)) {
      auditLog = readFileSync(auditPath, "utf8")
    }
  } catch {}
  
  const events = auditLog
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
  
  // 按操作类型统计
  const byOperation = {}
  for (const e of events) {
    const op = e.operation || "unknown"
    byOperation[op] = (byOperation[op] || 0) + 1
  }
  
  const summary = {
    totalEvents: events.length,
    topOperations: Object.entries(byOperation)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([op, count]) => ({ operation: op, count })),
  }
  
  console.log(`  总审计事件：${summary.totalEvents}`)
  console.log(`  高频操作：${summary.topOperations.map((o) => `${o.operation}(${o.count})`).join(", ")}`)
  
  return summary
}

// ===== 3. 品牌合规检查 =====
function checkBrandCompliance() {
  console.log("[rsi-governance] 运行品牌合规检查...")
  
  let output = ""
  try {
    output = run("bun scripts/brand-guard.mjs 2>&1")
  } catch (e) {
    output = e.stdout || e.message || ""
  }
  
  const passed = !output.includes("违规") && !output.includes("检出")
  console.log(`  品牌合规：${passed ? "通过" : "存在违规"}`)
  
  return { passed, output: output.substring(0, 200) }
}

// ===== 4. 极简主义检查 =====
function checkMinimalism() {
  console.log("[rsi-governance] 运行极简主义检查...")
  
  let output = ""
  try {
    output = run("bun scripts/check-workspace-junk.mjs 2>&1")
  } catch (e) {
    output = e.stdout || e.message || ""
  }
  
  const passed = !output.includes("违规") && !output.includes("检出")
  console.log(`  极简主义：${passed ? "通过" : "存在冗余文件"}`)
  
  return { passed, output: output.substring(0, 200) }
}

// ===== 5. 测试覆盖率趋势 =====
function checkCoverageTrend() {
  console.log("[rsi-governance] 检查测试覆盖率趋势...")
  
  const baselinePath = "scripts/rsi-coverage-baseline.json"
  if (!existsSync(baselinePath)) {
    console.log("  无基线文件，跳过")
    return { available: false }
  }
  
  try {
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8"))
    console.log(`  基线：通过 ${baseline.testsPassed}，失败 ${baseline.testsFailed}`)
    return { available: true, baseline }
  } catch {
    return { available: false }
  }
}

// ===== 主逻辑 =====
function main() {
  console.log(`[rsi-governance] 季度治理复盘：${quarter}\n`)
  
  const report = {
    quarter,
    timestamp: new Date().toISOString(),
    rsiSummary: collectRSILogSummary(),
    securityEvents: collectSecurityEvents(),
    brandCompliance: checkBrandCompliance(),
    minimalism: checkMinimalism(),
    coverageTrend: checkCoverageTrend(),
    recommendations: [],
  }
  
  // 生成建议
  if (report.rsiSummary.promptOptimizations === 0) {
    report.recommendations.push("本季度未进行提示词优化，建议运行 prompt-optimize.mjs")
  }
  if (report.rsiSummary.refactorings === 0) {
    report.recommendations.push("本季度未进行代码重构，建议运行 rsi-refactor.mjs")
  }
  if (!report.brandCompliance.passed) {
    report.recommendations.push("品牌合规存在违规，需立即修复")
  }
  if (!report.minimalism.passed) {
    report.recommendations.push("极简主义检查未通过，需清理冗余文件")
  }
  
  // 输出
  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    const reportPath = `scripts/rsi-governance-${quarter}.json`
    writeFileSync(reportPath, JSON.stringify(report, null, 2))
    console.log(`\n[rsi-governance] 复盘报告已保存：${reportPath}`)
    console.log(`\n[rsi-governance] 建议：`)
    for (const r of report.recommendations) {
      console.log(`  - ${r}`)
    }
  }
}

main()