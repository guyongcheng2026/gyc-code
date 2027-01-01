#!/usr/bin/env node
// RSI 阶段 4：闭环编排器（rsi-governance-loop.mjs）
//
// 目标：把已有治理工具串成自动治理流水线：
//   vuln-watch → auto-patch → 审计留痕（漏洞闭环）
//   brand-guard → check-workspace-junk → lint-boundary（合规检查）
//   rsi-governance-review（季度治理复盘）
//   生成统一治理报告，写入审计哈希链
//
// 流程：漏洞检测 → 自动补丁 → 回归验证 → 审计留痕
//      → 品牌合规 → 工作区极简 → 边界守卫
//      → 治理复盘 → 综合报告
//
// 用法:
//   bun scripts/rsi-governance-loop.mjs               运行完整治理流水线
//   bun scripts/rsi-governance-loop.mjs --json        输出 JSON 格式（供 CI 集成）
//   bun scripts/rsi-governance-loop.mjs --dry-run     仅分析不执行（预览）
//
// 环境变量:
//   GYCCODE_GOVERNANCE_QUARTER   季度标识（默认自动计算，如 2026-Q4）
//   GYCCODE_GOVERNANCE_DRY_RUN   1=仅分析不执行

import { readFileSync, writeFileSync, existsSync } from "fs"
import { execSync } from "child_process"
import { recordAudit } from "../src/core/audit/service"

const args = process.argv.slice(2)
const jsonOutput = args.includes("--json")
const dryRun = args.includes("--dry-run") || process.env.GYCCODE_GOVERNANCE_DRY_RUN !== "0"
const quarter = process.env.GYCCODE_GOVERNANCE_QUARTER || autoDetectQuarter()

function autoDetectQuarter() {
  const now = new Date()
  const q = Math.floor(now.getMonth() / 3) + 1
  return `${now.getFullYear()}-Q${q}`
}

/** 运行一个子脚本，捕获输出并返回是否通过。 */
function runCheck(name, command) {
  console.log(`[rsi-governance-loop] 运行：${name} ...`)
  let output = ""
  let passed = false
  try {
    output = execSync(command, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 120000 }).trim()
    passed = true
    console.log(`  ✓ ${name} 通过`)
  } catch (e) {
    output = e.stdout || e.message || ""
    passed = false
    console.log(`  ✗ ${name} 失败：${e.message}`)
  }
  return { name, passed, output }
}

/** 执行一个 RSI 流水线步骤（可能失败但不中断整体）。 */
function runStep(name, command) {
  const result = runCheck(name, command)
  return result
}

// ===== 1. 漏洞闭环：vuln-watch → auto-patch → 审计留痕 =====
function runVulnLoop() {
  console.log("\n[rsi-governance-loop] 阶段 1：漏洞闭环（vuln-watch → auto-patch → 审计留痕）")
  const result = runCheck("vuln-watch", "bun scripts/vuln-watch.mjs 2>&1")
  let p1Count = 0, p2Count = 0
  const vulnLines = (result.output || "").split("\n").filter((l) => /(P[123]).*?([a-zA-Z0-9-]+@[\d.]+)/.test(l))
  for (const line of vulnLines) {
    const m = line.match(/(P[123])/)
    if (m) {
      if (m[1] === "P1") p1Count++
      if (m[1] === "P2") p2Count++
    }
  }
  if (p1Count > 0 || p2Count > 0) {
    // 自动生成补丁模板
    const patchResult = runCheck("auto-patch", "bun scripts/auto-patch.mjs --create-issue 2>&1")
    if (patchResult.passed) {
      recordAudit({
        operation: "rsi-vuln-fix",
        target: `p1:${p1Count},p2:${p2Count}`,
        result: "allow",
        diffSummary: `自动生成 ${p1Count} 个 P1、${p2Count} 个 P2 漏洞补丁模板`,
        detail: JSON.stringify({ p1Count, p2Count, timestamp: new Date().toISOString() }),
      })
    }
  }
  return { p1Count, p2Count, passed: result.passed }
}

// ===== 2. 合规检查：brand-guard / check-workspace-junk / lint-boundary =====
function runComplianceChecks() {
  console.log("\n[rsi-governance-loop] 阶段 2：合规检查（品牌/垃圾/边界）")
  const checks = [
    { name: "品牌合规守卫", command: "bun scripts/brand-guard.mjs 2>&1" },
    { name: "工作区垃圾文件检查", command: "bun scripts/check-workspace-junk.mjs 2>&1" },
    { name: "边界守卫 lint-boundary", command: "bun scripts/lint-boundary.mjs 2>&1" },
  ]
  const results = checks.map((c) => runCheck(c.name, c.command))
  return results
}

// ===== 3. 治理复盘 =====
function runGovernanceReview() {
  console.log("\n[rsi-governance-loop] 阶段 3：治理复盘（rsi-governance-review）")
  return runCheck("rsi-governance-review", "bun scripts/rsi-governance-review.mjs 2>&1")
}

// ===== 主逻辑 =====
function main() {
  console.log(`[rsi-governance-loop] 阶段 4 治理闭环编排：${quarter}\n`)
  if (dryRun) {
    console.log("[rsi-governance-loop] dry-run 模式，仅预览不执行\n")
  }

  const startTime = Date.now()
  const results = {
    quarter,
    timestamp: new Date().toISOString(),
    dryRun,
    vulnLoop: null,
    compliance: [],
    governance: null,
    overall: "passed",
  }

  // 1. 漏洞闭环
  if (!dryRun) {
    results.vulnLoop = runVulnLoop()
  } else {
    console.log("[rsi-governance-loop] dry-run：跳过漏洞闭环执行")
    results.vulnLoop = { p1Count: 0, p2Count: 0, passed: true, skipped: true }
  }

  // 2. 合规检查
  if (!dryRun) {
    results.compliance = runComplianceChecks()
  } else {
    console.log("[rsi-governance-loop] dry-run：跳过合规检查执行")
    results.compliance = [
      { name: "品牌合规守卫", passed: true, skipped: true },
      { name: "工作区垃圾文件检查", passed: true, skipped: true },
      { name: "边界守卫 lint-boundary", passed: true, skipped: true },
    ]
  }

  // 3. 治理复盘
  if (!dryRun) {
    results.governance = runGovernanceReview()
  } else {
    console.log("[rsi-governance-loop] dry-run：跳过治理复盘执行")
    results.governance = { passed: true, skipped: true }
  }

  // 汇总
  const allPassed =
    results.vulnLoop.passed &&
    results.compliance.every((c) => c.passed) &&
    results.governance.passed
  results.overall = allPassed ? "passed" : "failed"

  const elapsed = Date.now() - startTime
  console.log(`\n[rsi-governance-loop] 治理闭环完成：${results.overall === "passed" ? "全部通过" : "存在问题"}`)
  console.log(`  耗时：${elapsed}ms`)
  console.log(`  漏洞：P1=${results.vulnLoop.p1Count}, P2=${results.vulnLoop.p2Count}`)
  console.log(`  合规：${results.compliance.filter((c) => c.passed).length}/${results.compliance.length} 通过`)
  console.log(`  复盘：${results.governance.passed ? "通过" : "失败"}`)

  // 写入审计哈希链
  if (!dryRun) {
    const diffSummary = `P2 阶段治理闭环：${results.overall}，P1=${results.vulnLoop.p1Count}, P2=${results.vulnLoop.p2Count}，合规=${results.compliance.filter((c) => c.passed).length}/${results.compliance.length}`
    try {
      recordAudit({
        operation: "rsi-governance-loop",
        target: quarter,
        result: results.overall === "passed" ? "allow" : "deny",
        diffSummary,
        detail: JSON.stringify({
          quarter,
          vulnLoop: results.vulnLoop,
          compliance: results.compliance.map((c) => ({ name: c.name, passed: c.passed })),
          governance: results.governance.passed,
          elapsedMs: elapsed,
          timestamp: new Date().toISOString(),
        }),
      })
      console.log("[rsi-governance-loop] 审计记录已写入哈希链")
    } catch (e) {
      console.error(`[rsi-governance-loop] 审计写入失败：${e.message}`)
    }
  }

  // 输出报告
  if (jsonOutput) {
    console.log(JSON.stringify(results, null, 2))
  } else {
    const reportPath = `scripts/rsi-governance-${quarter}.json`
    writeFileSync(reportPath, JSON.stringify(results, null, 2))
    console.log(`\n[rsi-governance-loop] 治理报告已保存：${reportPath}`)
  }

  process.exit(results.overall === "passed" ? 0 : 1)
}

main()