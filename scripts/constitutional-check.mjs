#!/usr/bin/env node
// RSI 阶段 0.5：宪法约束检查器（constitutional-check.mjs）
//
// 在每次自改进生成补丁前，对补丁目标进行静态宪法评估。命中受保护路径或禁止
// 操作时退出码 1 并输出违宪详情，直接拒绝，无需进入人工审批。
// 学术原型：Constitutional AI（Bai et al. 2022, arXiv:2212.08073）。
//
// 宪法定义见 src/core/constitution/rules.ts（单一事实来源）。
//
// 用法:
//   bun scripts/constitutional-check.mjs <file...>        检查指定文件路径
//   bun scripts/constitutional-check.mjs --staged         检查 git 暂存区文件
//   bun scripts/constitutional-check.mjs --op <operation> 检查单个操作类型（可多次）
//
// 退出码: 0=合宪，1=违宪（拒绝）

import { execSync } from "child_process"
import { checkPath, checkOperation } from "../src/core/constitution/rules"

const args = process.argv.slice(2)
const violations = []

function getStagedFiles() {
  try {
    const out = execSync("git diff --cached --name-only --diff-filter=ACMR", { encoding: "utf8" })
    return out.trim().split("\n").filter(Boolean)
  } catch {
    return []
  }
}

// 收集待检查目标与操作
const targets = []
const operations = []

if (args.includes("--staged")) {
  targets.push(...getStagedFiles())
} else {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--op") {
      if (i + 1 < args.length) operations.push(args[i + 1])
      i++
    } else if (!args[i].startsWith("--")) {
      targets.push(args[i])
    }
  }
}

// 路径违宪检查
for (const t of targets) {
  const v = checkPath(t)
  if (v) violations.push(v)
}

// 操作违宪检查
for (const op of operations) {
  const v = checkOperation(op)
  if (v) violations.push(v)
}

// 输出
if (violations.length > 0) {
  console.error(`\n[constitutional-check] 检出 ${violations.length} 处违宪（直接拒绝，无需进入人工审批）：`)
  for (const v of violations) {
    console.error(`  [${v.rule}] ${v.reason}`)
  }
  process.exit(1)
}

console.log(`[constitutional-check] ${targets.length} 个目标、${operations.length} 个操作均合宪`)