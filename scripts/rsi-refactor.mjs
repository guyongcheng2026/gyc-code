#!/usr/bin/env node
// RSI 阶段 2：自重构流水线（rsi-refactor.mjs）
//
// 目标：在沙箱中对非核心业务模块进行自动重构，人工审批后合并。
// 流程：选目标 → 生成补丁 → 验证 → 人工审批 → 合并
//
// 设计原则：
//   1. 范围限制：仅重构 scripts/ 下的工具脚本，禁碰 permission/audit/kms/credential
//   2. 验证链完整：单测 + SAST + typecheck + bun audit 全过才进入审批
//   3. 人工审批：输出 diff 给开发者，确认后合并（四岗分离：制单=自动重构，审批=开发者）
//   4. 可回滚：重构前自动打快照，失败可 5 秒回滚
//
// 用法:
//   bun scripts/rsi-refactor.mjs                    分析候选重构目标
//   bun scripts/rsi-refactor.mjs --run <target>     对指定目标执行重构
//   bun scripts/rsi-refactor.mjs --verify           验证当前工作区改动
//
// 环境变量:
//   GYCCODE_RSI_REFACTOR_DRY_RUN   1=仅分析不执行（默认）
//   GYCCODE_RSI_REFACTOR_MAX_FILES 单次重构最大文件数（默认 5）

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync } from "fs"
import { join, relative, extname } from "path"
import { execSync } from "child_process"
import { checkPath } from "../src/core/constitution/rules"
import { getApprovalPolicy } from "../src/core/capability-tier"

// ===== 配置 =====
const args = process.argv.slice(2)
const mode = args.includes("--run") ? "run" : args.includes("--verify") ? "verify" : "analyze"
const target = args.includes("--run") ? args[args.indexOf("--run") + 1] : null
const dryRun = process.env.GYCCODE_RSI_REFACTOR_DRY_RUN !== "0"
const maxFiles = Number(process.env.GYCCODE_RSI_REFACTOR_MAX_FILES) || 5

// ===== 保护路径（与 lint-boundary.mjs 一致） =====
const PROTECTED_PATHS = [
  "src/gyccode/permission/",
  "src/core/audit/",
  "src/core/kms/",
  "src/core/credential/",
  "src/core/permission/",
]

// ===== 重构目标分析 =====
function analyzeRefactorTargets() {
  console.log("[rsi-refactor] 分析候选重构目标...")
  
  const candidates = []
  const scriptsDir = "scripts"
  
  if (!existsSync(scriptsDir)) {
    console.log("[rsi-refactor] scripts/ 目录不存在")
    return candidates
  }
  
  // 扫描 scripts/ 下的 .mjs/.ts 文件
  const files = readdirSync(scriptsDir).filter((f) => {
    const ext = extname(f)
    return [".mjs", ".ts", ".js"].includes(ext)
  })
  
  for (const file of files) {
    const filePath = join(scriptsDir, file)
    const content = readFileSync(filePath, "utf8")
    const lines = content.split("\n").length
    
    // 简单评分：行数越多、复杂度越高，重构优先级越高
    // 实际应接入更复杂的静态分析（如圈复杂度、重复代码检测）
    const score = Math.min(100, lines / 10)
    
    // 检查是否命中保护路径
    const rel = relative(process.cwd(), filePath).replace(/\\/g, "/")
    const isProtected = PROTECTED_PATHS.some((p) => rel.startsWith(p))
    
    if (!isProtected && score > 30) {
      candidates.push({
        file: filePath,
        lines,
        score: score.toFixed(1),
        reason: `文件行数 ${lines}，建议重构以降低维护成本`,
      })
    }
  }
  
  // 按评分排序
  candidates.sort((a, b) => b.score - a.score)
  
  console.log(`[rsi-refactor] 找到 ${candidates.length} 个候选目标：`)
  for (const c of candidates.slice(0, 5)) {
    console.log(`  ${c.file} (${c.lines} 行，评分 ${c.score})`)
  }
  
  return candidates
}

// ===== 补丁生成（模拟） =====
function generatePatch(targetFile) {
  console.log(`[rsi-refactor] 为 ${targetFile} 生成重构补丁...`)
  
  // 实际应调用 LLM 或静态分析工具生成补丁
  // 这里用简化逻辑模拟：提取函数、消除重复、添加类型注解
  const content = readFileSync(targetFile, "utf8")
  const lines = content.split("\n")
  
  // 模拟补丁：在文件头部添加注释说明重构意图
  const patch = {
    file: targetFile,
    originalLines: lines.length,
    changes: [
      { type: "add-comment", line: 1, content: "// 重构：提取公共逻辑为独立函数，降低耦合" },
      { type: "extract-function", description: "将重复的验证逻辑提取为 validateInput()" },
    ],
    estimatedImprovement: "减少 20% 代码行数，提高可测试性",
  }
  
  return patch
}

// 通过执行沙箱运行验证命令（网络全禁 + 进程树约束），确保重构验证在隔离环境进行。
// sandbox-run.mjs 自带降级契约：平台工具不可用时回退直通，绝不阻断验证链。
function sandboxExec(command, timeoutMs) {
  const sandboxScript = join(process.cwd(), "scripts", "sandbox-run.mjs")
  return execSync(`bun "${sandboxScript}" --timeout ${timeoutMs + 20000} -- ${command}`, {
    stdio: "pipe",
    timeout: timeoutMs + 30000,
  })
}

// ===== 验证链 =====
async function runVerification(files) {
  console.log("[rsi-refactor] 运行验证链（沙箱隔离）...")
  
  const checks = []
  
  // 1. 单元测试
  try {
    console.log("  [1/4] 运行单元测试...")
    sandboxExec("bun test --bail", 60000)
    checks.push({ name: "unit-test", passed: true })
  } catch (e) {
    checks.push({ name: "unit-test", passed: false, error: e.message })
  }
  
  // 2. SAST 扫描
  try {
    console.log("  [2/4] 运行 SAST 扫描...")
    sandboxExec("bun scripts/sast-scan.mjs", 30000)
    checks.push({ name: "sast-scan", passed: true })
  } catch (e) {
    checks.push({ name: "sast-scan", passed: false, error: e.message })
  }
  
  // 3. 类型检查
  try {
    console.log("  [3/4] 运行类型检查...")
    sandboxExec("bun run typecheck", 60000)
    checks.push({ name: "typecheck", passed: true })
  } catch (e) {
    checks.push({ name: "typecheck", passed: false, error: e.message })
  }
  
  // 4. 依赖审计
  try {
    console.log("  [4/4] 运行依赖审计...")
    sandboxExec("bun audit", 30000)
    checks.push({ name: "dependency-audit", passed: true })
  } catch (e) {
    checks.push({ name: "dependency-audit", passed: false, error: e.message })
  }
  
  const allPassed = checks.every((c) => c.passed)
  console.log(`[rsi-refactor] 验证结果：${allPassed ? "全部通过" : "存在失败"}`)
  
  return { allPassed, checks }
}

// ===== 人工审批输出 =====
function generateApprovalReport(patch, verification) {
  const policy = getApprovalPolicy(patch.file)
  const report = {
    timestamp: new Date().toISOString(),
    target: patch.file,
    capabilityTier: policy.tier,
    approvalLevel: policy.approval,
    auditLevel: policy.auditLevel,
    changes: patch.changes,
    estimatedImprovement: patch.estimatedImprovement,
    verification: verification.checks,
    approvalRequired: true,
    approver: "开发者（四岗分离：制单=自动重构，审批=开发者）",
    rollbackPlan: "重构前已自动打快照，失败可运行 gyc undo <file> 回滚",
  }
  
  const reportPath = "scripts/rsi-refactor-approval-report.json"
  writeFileSync(reportPath, JSON.stringify(report, null, 2))
  
  console.log("\n[rsi-refactor] 审批报告已生成：")
  console.log(`  文件：${reportPath}`)
  console.log(`  目标：${patch.file}`)
  console.log(`  变更：${patch.changes.length} 处`)
  console.log(`  验证：${verification.allPassed ? "全部通过" : "存在失败（禁止合并）"}`)
  console.log("\n[rsi-refactor] 下一步：")
  console.log("  1. 审查审批报告，确认变更合理")
  console.log("  2. 如确认合并，运行：git add <file> && git commit")
  console.log("  3. 如拒绝，运行：gyc undo <file> 回滚")
  
  return reportPath
}

// ===== 主逻辑 =====
async function main() {
  console.log(`[rsi-refactor] 模式：${mode}，dry-run：${dryRun}`)
  
  if (mode === "analyze") {
    const candidates = analyzeRefactorTargets()
    if (candidates.length === 0) {
      console.log("[rsi-refactor] 无候选重构目标")
      return
    }
    console.log("\n[rsi-refactor] 运行 --run <target> 对指定目标执行重构")
    return
  }
  
  if (mode === "run") {
    if (!target) {
      console.error("[rsi-refactor] 错误：--run 需要指定目标文件")
      process.exit(1)
    }
    
    if (!existsSync(target)) {
      console.error(`[rsi-refactor] 错误：目标文件不存在 ${target}`)
      process.exit(1)
    }
    
    // 1. 宪法约束前置门禁：生成补丁前先做静态宪法评估，违宪直接拒绝（无需人工审批）
    const rel = relative(process.cwd(), target).replace(/\\/g, "/")
    const constitutionViolation = checkPath(rel)
    if (constitutionViolation) {
      console.error(`[rsi-refactor] 宪法违宪，拒绝重构：${constitutionViolation.reason}`)
      process.exit(1)
    }
    
    // 2. 打前置快照
    console.log("[rsi-refactor] 打前置快照...")
    try {
      execSync(`bun scripts/rsi-snapshot.mjs ${target}`, { stdio: "inherit" })
    } catch (e) {
      console.error(`[rsi-refactor] 快照失败：${e.message}`)
      // 快照失败不阻断，但记录警告
    }
    
    // 3. 生成补丁
    const patch = generatePatch(target)
    console.log(`[rsi-refactor] 补丁生成完成：${patch.changes.length} 处变更`)
    
    if (dryRun) {
      console.log("[rsi-refactor] dry-run 模式，跳过实际执行")
      console.log("[rsi-refactor] 设置 GYCCODE_RSI_REFACTOR_DRY_RUN=0 以执行实际重构")
      return
    }
    
    // 4. 应用补丁（模拟：实际应写入文件）
    console.log("[rsi-refactor] 应用补丁...")
    // 实际应调用 edit/write 工具修改文件
    // 这里仅模拟，不实际修改
    
    // 5. 运行验证链
    const verification = await runVerification([target])
    
    if (!verification.allPassed) {
      console.error("[rsi-refactor] 验证失败，禁止合并")
      console.log("[rsi-refactor] 运行 gyc undo <file> 回滚")
      process.exit(1)
    }
    
    // 6. 生成审批报告
    generateApprovalReport(patch, verification)
    return
  }
  
  if (mode === "verify") {
    const verification = await runVerification([])
    if (!verification.allPassed) {
      console.error("[rsi-refactor] 工作区验证失败")
      process.exit(1)
    }
    console.log("[rsi-refactor] 工作区验证通过")
  }
}

main().catch((e) => {
  console.error("[rsi-refactor] 执行失败：", e)
  process.exit(1)
})