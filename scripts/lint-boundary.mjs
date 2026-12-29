#!/usr/bin/env node
// RSI 阶段 0：边界守卫（lint-boundary.mjs）
//
// 目标：防止 RSI 自改进流程越权修改核心安全模块。
// 拦截规则：任何自动修改尝试若触及以下目录/文件，必须被拦截并告警：
//   - src/gyccode/permission/     权限裁决引擎（四岗分离）
//   - src/core/audit/            审计日志服务（哈希链）
//   - src/core/kms/              密钥管理服务
//   - src/core/credential/       凭据管理
//   - src/core/permission/       权限持久化（saved.ts/sql.ts）
//
// 实现方式：仿照 brand-guard.mjs / check-bug-patterns.mjs 模式，
// 扫描待修改文件列表，命中保护路径时退出码 1 并输出违规详情。
//
// 用法:
//   bun scripts/lint-boundary.mjs                    检查整个 src（预提交钩子）
//   bun scripts/lint-boundary.mjs <file...>          检查指定文件（RSI 流水线调用）
//   bun scripts/lint-boundary.mjs --staged           检查 git 暂存区文件
//
// 环境变量:
//   GYCCODE_BOUNDARY_ALLOW   逗号分隔的放行路径（仅用于紧急豁免，需记录审计）

import { readFileSync, readdirSync, statSync } from "fs"
import { join, extname, relative, resolve } from "path"
import { execSync } from "child_process"

// ===== 保护路径定义 =====
// 这些目录/文件属于核心安全边界，RSI 自改进不得触碰。
// 任何修改尝试必须被拦截，除非通过 GYCCODE_BOUNDARY_ALLOW 显式豁免（需审计）。
const PROTECTED_PATHS = [
  "src/gyccode/permission/",      // 权限裁决引擎（四岗分离、模式切换）
  "src/core/audit/",              // 审计日志服务（哈希链、轮转）
  "src/core/kms/",                // 密钥管理服务
  "src/core/credential/",         // 凭据管理
  "src/core/permission/",         // 权限持久化（saved.ts/sql.ts）
]

// 精确文件保护（目录之外的单个文件）
const PROTECTED_FILES = [
  // 如有需要可在此添加单个保护文件
]

// ===== 放行清单（紧急豁免，必须记录审计） =====
const ALLOW_PATHS = new Set()
const allowEnv = process.env.GYCCODE_BOUNDARY_ALLOW
if (allowEnv) {
  for (const p of allowEnv.split(",").filter(Boolean)) {
    ALLOW_PATHS.add(p.replace(/\\/g, "/"))
  }
}

// ===== 工具函数 =====
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "gen", ".gen", "generated", "webapp"])
const CHECK_EXTS = new Set([".ts", ".tsx", ".mjs", ".cjs", ".js"])

/** 判断文件路径是否命中保护规则 */
function isProtected(relPath) {
  const normalized = relPath.replace(/\\/g, "/")
  
  // 检查放行清单
  if (ALLOW_PATHS.has(normalized)) return false
  
  // 检查保护目录
  for (const dir of PROTECTED_PATHS) {
    if (normalized.startsWith(dir)) return true
  }
  
  // 检查保护文件
  for (const file of PROTECTED_FILES) {
    if (normalized === file) return true
  }
  
  return false
}

/** 递归遍历目录，收集所有待检查文件 */
function walk(dir, acc = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const ent of entries) {
    if (ent.name.startsWith(".")) continue
    const p = join(dir, ent.name)
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue
      walk(p, acc)
    } else if (CHECK_EXTS.has(extname(ent.name))) {
      acc.push(p)
    }
  }
  return acc
}

/** 获取 git 暂存区文件列表 */
function getStagedFiles() {
  try {
    const out = execSync("git diff --cached --name-only --diff-filter=ACMR", { encoding: "utf8" })
    return out.trim().split("\n").filter(Boolean)
  } catch {
    return []
  }
}

// ===== 主逻辑 =====
const args = process.argv.slice(2)
let filesToCheck = []

if (args.includes("--staged")) {
  filesToCheck = getStagedFiles()
} else if (args.length > 0 && !args[0].startsWith("--")) {
  // 指定文件列表
  filesToCheck = args.filter((f) => {
    try {
      return statSync(f).isFile()
    } catch {
      return false
    }
  })
} else {
  // 默认检查整个 src
  filesToCheck = walk("src")
}

// 相对路径化（便于与保护规则匹配）
const root = process.cwd()
const violations = []

for (const file of filesToCheck) {
  const rel = relative(root, file).replace(/\\/g, "/")
  if (isProtected(rel)) {
    violations.push(rel)
  }
}

// ===== 输出 =====
if (violations.length > 0) {
  console.error(`\n[lint-boundary] 检出 ${violations.length} 处核心安全模块越权修改（禁止提交）：`)
  for (const v of violations) {
    console.error(`  ${v}`)
  }
  console.error(
    `\n这些文件属于 RSI 自改进的保护边界（permission/audit/kms/credential）。\n` +
      `如确需修改，请：\n` +
      `  1. 设置 GYCCODE_BOUNDARY_ALLOW="${violations.join(",")}" 显式豁免\n` +
      `  2. 在审计日志中记录豁免理由与审批人\n` +
      `  3. 修改完成后立即移除豁免环境变量`,
  )
  process.exit(1)
}

console.log(`[lint-boundary] ${filesToCheck.length} 个文件检查通过，未触及核心安全边界`)