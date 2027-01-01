#!/usr/bin/env node
// RSI 阶段 2：逆向兼容性检查（backward-compat-check.mjs）
//
// 目标：自改进补丁不得引入破坏性变更——重构前后文件的导出符号集合只增不减。
// 原理：提取 git HEAD 版本与工作区（或暂存区）版本的 export 符号，做差集；
// HEAD 中存在而新版本缺失的导出即为破坏性变更，退出码 1。
//
// 用法:
//   bun scripts/backward-compat-check.mjs <file...>    检查指定文件（工作区 vs HEAD）
//   bun scripts/backward-compat-check.mjs --staged     检查暂存区文件（暂存 vs HEAD）
//
// 退出码: 0=兼容，1=存在破坏性变更（禁止合并）

import { readFileSync } from "fs"
import { execSync } from "child_process"

/** 从源码内容提取导出符号集合（函数/常量/类/类型/枚举 + default）。 */
function extractExports(content) {
  const exports = new Set()
  const re = /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function|const|let|var|class|type|interface|enum)\s+(\w+)/gm
  let m
  while ((m = re.exec(content))) exports.add(m[1])
  if (/^export\s+default\s/m.test(content)) exports.add("default")
  return exports
}

/** 取文件在指定 git ref（HEAD / :index）的内容；新文件返回 null。 */
function getGitVersion(ref, file) {
  try {
    return execSync(`git show "${ref}:${file}"`, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
  } catch {
    return null
  }
}

function getStagedFiles() {
  try {
    const out = execSync("git diff --cached --name-only --diff-filter=ACMR", { encoding: "utf8" })
    return out.trim().split("\n").filter(Boolean).filter((f) => /\.(ts|tsx|mjs|js)$/.test(f))
  } catch {
    return []
  }
}

// ===== 主逻辑 =====
const args = process.argv.slice(2)
const useStaged = args.includes("--staged")
const files = useStaged ? getStagedFiles() : args.filter((f) => !f.startsWith("--"))

if (files.length === 0) {
  console.log("[backward-compat] 无待检查文件")
  process.exit(0)
}

const violations = []

for (const file of files) {
  const newContent = useStaged ? getGitVersion("", file) : readFileSync(file, "utf8")
  const oldContent = getGitVersion("HEAD", file)

  // 新文件（HEAD 无版本）：无旧导出可破坏，跳过
  if (oldContent === null) {
    console.log(`[backward-compat] ${file}：新文件，跳过`)
    continue
  }
  // 读取失败（如文件被删除）：git show HEAD 有但工作区读不到 → 破坏性
  if (newContent === null) {
    violations.push({ file, removed: ["<整文件被删除>"] })
    continue
  }

  const oldExports = extractExports(oldContent)
  const newExports = extractExports(newContent)
  const removed = [...oldExports].filter((e) => !newExports.has(e))

  if (removed.length > 0) {
    violations.push({ file, removed })
  } else {
    console.log(`[backward-compat] ${file}：${oldExports.size} 个导出完整保留`)
  }
}

if (violations.length > 0) {
  console.error(`\n[backward-compat] 检出 ${violations.length} 个文件存在破坏性变更（禁止合并）：`)
  for (const v of violations) {
    console.error(`  ${v.file} 删除导出：${v.removed.join(", ")}`)
  }
  console.error(`\n导出符号是下游依赖契约，删除即破坏性变更。如确需删除：`)
  console.error(`  1. 先确认无调用方（全仓 grep 导出名）`)
  console.error(`  2. 走废弃流程（标记 deprecated，下个大版本再删）`)
  process.exit(1)
}

console.log(`[backward-compat] ${files.length} 个文件检查通过，导出符号无破坏`)