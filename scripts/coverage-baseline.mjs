#!/usr/bin/env node
// RSI 阶段 2：覆盖率基线固化脚本（coverage-baseline.mjs）
//
// 目标：固化当前测试覆盖率基线，供后续重构对比。
// 由于 bun test --coverage 在当前环境崩溃（napi_reference_unref panic），
// 本脚本采用替代方案：统计测试通过数与文件数，作为简化基线。
//
// 用法:
//   bun scripts/coverage-baseline.mjs           生成基线报告
//   bun scripts/coverage-baseline.mjs --check   对比当前与基线，退化则退出码 1
//
// 环境变量:
//   GYCCODE_COVERAGE_BASELINE_PATH   基线文件路径（默认 scripts/rsi-coverage-baseline.json）

import { readFileSync, writeFileSync, existsSync } from "fs"
import { execSync } from "child_process"

const args = process.argv.slice(2)
const mode = args.includes("--check") ? "check" : "generate"
const baselinePath = process.env.GYCCODE_COVERAGE_BASELINE_PATH || "scripts/rsi-coverage-baseline.json"

// ===== 生成基线 =====
function generateBaseline() {
  console.log("[coverage-baseline] 运行测试套件...")
  
  let testOutput = ""
  try {
    testOutput = execSync("bun test src/core src/gyccode/memory src/llm src/cli/tui src/cli/core src/cli/cmd 2>&1", {
      encoding: "utf8",
      timeout: 120000,
      maxBuffer: 10 * 1024 * 1024,
    })
  } catch (e) {
    // bun test 失败时也会输出结果，从 error.stdout 获取
    testOutput = e.stdout || e.message || ""
  }
  
  // 解析测试结果
  const passMatch = testOutput.match(/(\d+) pass/)
  const failMatch = testOutput.match(/(\d+) fail/)
  const ranMatch = testOutput.match(/Ran (\d+) tests across (\d+) files/)
  
  const baseline = {
    timestamp: new Date().toISOString(),
    testsPassed: passMatch ? parseInt(passMatch[1]) : 0,
    testsFailed: failMatch ? parseInt(failMatch[1]) : 0,
    totalTests: ranMatch ? parseInt(ranMatch[1]) : 0,
    totalFiles: ranMatch ? parseInt(ranMatch[2]) : 0,
    note: "简化基线：bun test --coverage 在当前环境崩溃，改用测试通过数作为代理指标",
  }
  
  writeFileSync(baselinePath, JSON.stringify(baseline, null, 2))
  console.log(`[coverage-baseline] 基线已保存：${baselinePath}`)
  console.log(`  通过：${baseline.testsPassed}，失败：${baseline.testsFailed}，总计：${baseline.totalTests}`)
  
  return baseline
}

// ===== 对比基线 =====
function checkBaseline() {
  if (!existsSync(baselinePath)) {
    console.error(`[coverage-baseline] 错误：基线文件不存在 ${baselinePath}`)
    console.log("[coverage-baseline] 请先运行 bun scripts/coverage-baseline.mjs 生成基线")
    process.exit(1)
  }
  
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"))
  console.log("[coverage-baseline] 运行测试套件...")
  
  let testOutput = ""
  try {
    testOutput = execSync("bun test src/core src/gyccode/memory src/llm src/cli/tui src/cli/core src/cli/cmd 2>&1", {
      encoding: "utf8",
      timeout: 120000,
      maxBuffer: 10 * 1024 * 1024,
    })
  } catch (e) {
    testOutput = e.stdout || e.message || ""
  }
  
  const passMatch = testOutput.match(/(\d+) pass/)
  const failMatch = testOutput.match(/(\d+) fail/)
  
  const currentPassed = passMatch ? parseInt(passMatch[1]) : 0
  const currentFailed = failMatch ? parseInt(failMatch[1]) : 0
  
  console.log(`[coverage-baseline] 基线：通过 ${baseline.testsPassed}，失败 ${baseline.testsFailed}`)
  console.log(`[coverage-baseline] 当前：通过 ${currentPassed}，失败 ${currentFailed}`)
  
  // 退化判定：通过数下降超过 5% 或失败数上升
  const passDrop = baseline.testsPassed > 0 ? (baseline.testsPassed - currentPassed) / baseline.testsPassed : 0
  const failIncrease = currentFailed - baseline.testsFailed
  
  if (passDrop > 0.05 || failIncrease > 0) {
    console.error(`[coverage-baseline] 退化检测：通过率下降 ${(passDrop * 100).toFixed(1)}%，失败数增加 ${failIncrease}`)
    console.error("[coverage-baseline] 禁止合并，请修复测试或回滚")
    process.exit(1)
  }
  
  console.log("[coverage-baseline] 无退化，允许合并")
}

// ===== 主逻辑 =====
if (mode === "generate") {
  generateBaseline()
} else {
  checkBaseline()
}