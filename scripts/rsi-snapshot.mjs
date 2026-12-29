#!/usr/bin/env node
// RSI 阶段 0：自改进前置快照钩子（rsi-snapshot.mjs）
//
// 目标：在 RSI 自改进流程修改任何文件之前，自动调用现有备份机制打快照，
// 确保修改可回滚。复用现有 file-backup / snapshot / undo 能力，不新建存储。
//
// 设计原则：
//   1. 复用现有能力：调用 src/gyccode/tool/file-backup.ts 的 backup() 函数
//   2. 最小侵入：仅在 RSI 流水线修改前调用，不改变现有 edit/write 行为
//   3. 失败不阻断：快照失败只记警告，不阻断自改进流程（与 file-backup 语义一致）
//
// 用法:
//   bun scripts/rsi-snapshot.mjs <file...>           为指定文件打快照
//   bun scripts/rsi-snapshot.mjs --staged            为 git 暂存区文件打快照
//   bun scripts/rsi-snapshot.mjs --all-modified      为所有已修改文件打快照
//
// 环境变量:
//   GYCCODE_RSI_SNAPSHOT_ROOT   快照根目录（默认复用 file-backup 的 DEFAULT_ROOT）
//   GYCCODE_RSI_SKIP            逗号分隔的跳过路径（如已打过快照的文件）

import { existsSync, statSync } from "fs"
import { join, relative, resolve } from "path"
import { execSync } from "child_process"
import { Effect } from "effect"
import * as FileBackup from "../src/gyccode/tool/file-backup"

// ===== 配置 =====
const args = process.argv.slice(2)
let filesToSnapshot = []
const skipPaths = new Set()

const skipEnv = process.env.GYCCODE_RSI_SKIP
if (skipEnv) {
  for (const p of skipEnv.split(",").filter(Boolean)) {
    skipPaths.add(p.replace(/\\/g, "/"))
  }
}

// ===== 文件收集 =====
function getStagedFiles() {
  try {
    const out = execSync("git diff --cached --name-only --diff-filter=ACMR", { encoding: "utf8" })
    return out.trim().split("\n").filter(Boolean)
  } catch {
    return []
  }
}

function getModifiedFiles() {
  try {
    const out = execSync("git diff --name-only --diff-filter=ACMR", { encoding: "utf8" })
    return out.trim().split("\n").filter(Boolean)
  } catch {
    return []
  }
}

if (args.includes("--staged")) {
  filesToSnapshot = getStagedFiles()
} else if (args.includes("--all-modified")) {
  filesToSnapshot = getModifiedFiles()
} else {
  filesToSnapshot = args.filter((f) => {
    try {
      return statSync(f).isFile()
    } catch {
      return false
    }
  })
}

// 过滤跳过路径
const root = process.cwd()
filesToSnapshot = filesToSnapshot.filter((f) => {
  const rel = relative(root, f).replace(/\\/g, "/")
  return !skipPaths.has(rel)
})

if (filesToSnapshot.length === 0) {
  console.log("[rsi-snapshot] 无文件需要打快照")
  process.exit(0)
}

// ===== 执行快照 =====
console.log(`[rsi-snapshot] 为 ${filesToSnapshot.length} 个文件打前置快照...`)

const results = await Effect.runPromise(
  Effect.all(
    filesToSnapshot.map((file) =>
      Effect.gen(function* () {
        const absPath = resolve(file)
        const backupPath = yield* FileBackup.backup(absPath)
        if (backupPath) {
          return { file, ok: true, backupPath }
        } else {
          return { file, ok: false, backupPath: undefined }
        }
      }),
    ),
    { concurrency: 4 },
  ),
)

// ===== 输出结果 =====
let successCount = 0
let failCount = 0

for (const result of results) {
  if (result.ok) {
    successCount++
    console.log(`  ✓ ${result.file}`)
  } else {
    failCount++
    console.error(`  ✗ ${result.file}（快照失败，可能是新文件或权限问题）`)
  }
}

console.log(`[rsi-snapshot] 完成：成功 ${successCount}，失败 ${failCount}`)

// 失败不阻断：与 file-backup 语义一致，快照失败只记警告
// RSI 流水线可据此决定是否继续（默认继续，因为现有 edit/write 已有备份）
process.exit(0)