// 自动化补丁推送与修复验证（配合 vuln-watch.mjs 使用，7.6-P1）
//
// 用法:
//   bun scripts/auto-patch.mjs                       读取漏洞清单，输出可操作的补丁建议
//   bun scripts/auto-patch.mjs --create-issue        为每个高危漏洞生成 issue 模板（本地文件）
//   bun scripts/auto-patch.mjs --verify-report       生成修复验证报告（回归测试 + 漏洞复查）
//
// 说明：麦肯锡正面案例「数小时内完成修补」。本脚本将漏洞转化为可跟踪的修复项，
// 确保安全问题立即修复并闭环，不留长尾风险。
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "fs"
import { execSync } from "child_process"
import { join } from "path"

const VULN_REPORT = "vuln-report.json"
const OUT_DIR = "scripts/.auto-patch"

function loadVulns() {
  if (!existsSync(VULN_REPORT)) return []
  try {
    return JSON.parse(readFileSync(VULN_REPORT, "utf-8"))
  } catch {
    return []
  }
}

function patchTemplate(dep, vuln) {
  return `## 安全补丁：${dep.name}@${dep.version}

- 漏洞 ID：${vuln.id}
- 严重程度：${vuln.severity}
- 摘要：${vuln.summary}
- 修复版本：${vuln.fixed ?? "待确认"}
- 建议操作：将 ${dep.name} 升级至 ${vuln.fixed ?? "最新安全版本"}，或应用厂商补丁
- 验证方式：运行 bun audit / bun scripts/sast-scan.mjs 确认漏洞消除
- 闭环标准：修补后重新跑 vuln-watch，高危漏洞计数归零

### 修复步骤
1. 确认受影响代码路径：搜索 "${dep.name}" 的导入与使用
2. 更新 package.json / bun.lock 中的版本
3. 运行 bun install 重新锁定
4. 运行测试套件确保无回归
5. 提交 PR 并标记 "security" 标签

> 自动生成于 ${new Date().toISOString()}，由 gyccode 安全审计流程产生。
`
}

/** 修复验证报告模板：回归测试 + 漏洞复查结果。 */
function verificationReportTemplate(results) {
  const passed = results.filter((r) => r.passed).length
  const failed = results.filter((r) => !r.passed).length
  return `## 修复验证报告

生成时间：${new Date().toISOString()}
验证项总数：${results.length}
通过：${passed}
失败：${failed}

### 明细
${results.map((r) => `- [${r.passed ? "✓" : "✗"}] ${r.check}: ${r.detail}`).join("\n")}

### 结论
${failed === 0 ? "全部验证通过，可安全发布。" : "存在验证失败项，禁止发布，请先修复。"}

> 自动生成于 ${new Date().toISOString()}，由 gyccode 安全审计流程产生。
`
}

function runRegressionTest() {
  try {
    const result = execSync("bun test --preload ./scripts/bun-solid-preload.ts src/core src/gyccode/memory src/llm src/cli/tui src/cli/core src/cli/cmd 2>&1", {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    })
    return { passed: true, detail: "测试套件全部通过" }
  } catch (e) {
    return { passed: false, detail: e.stdout ? e.stdout.toString().slice(0, 500) : e.message }
  }
}

function runSastScan() {
  try {
    execSync("bun scripts/sast-scan.mjs 2>&1", { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 })
    return { passed: true, detail: "SAST 扫描无高危模式" }
  } catch (e) {
    return { passed: false, detail: e.stdout ? e.stdout.toString().slice(0, 500) : e.message }
  }
}

function verifyReportMode() {
  const results = [
    { check: "回归测试", ...runRegressionTest() },
    { check: "SAST 扫描", ...runSastScan() },
  ]
  const report = verificationReportTemplate(results)
  const reportFile = join(OUT_DIR, `verification-report-${new Date().toISOString().slice(0, 10)}.md`)
  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true })
  writeFileSync(reportFile, report, { encoding: "utf8" })
  console.log(report)
  console.log(`\n[auto-patch] 验证报告已写入：${reportFile}`)
  const allPassed = results.every((r) => r.passed)
  if (!allPassed) process.exit(1)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.includes("--verify-report")) {
    verifyReportMode()
  } else {
    const vulns = loadVulns()
  if (vulns.length === 0) {
    console.log("[auto-patch] 无待处理漏洞")
    process.exit(0)
  }

  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true })

  let count = 0
  for (const item of vulns) {
    const { dep, vuln } = item
    const safeName = dep.name.replace(/[^A-Za-z0-9]/g, "_")
    const file = join(OUT_DIR, `patch-${safeName}-${vuln.id}.md`)
    writeFileSync(file, patchTemplate(dep, vuln), { encoding: "utf8" })
    console.log(`[auto-patch] 已生成补丁建议：${file}`)
    count++
  }

  console.log(`\n[auto-patch] 共生成 ${count} 个补丁建议文件（${OUT_DIR}/）。`)
  console.log("[auto-patch] 建议：按严重程度排序处理，CRITICAL/HIGH 优先，修补后闭环验证。")
  }
}
