#!/usr/bin/env node
// RSI 阶段 1-2：失败模式库（failure-modes.mjs）
//
// 目标：记录历史自改进失败案例（误报增加、覆盖率下降、权限越界等），
// 作为训练数据与拦截规则，避免重复犯错。
// 数据：scripts/failure-modes.json（append-only，只增不删）
//
// 用法（CLI）:
//   bun scripts/failure-modes.mjs list                      列出全部失败模式
//   bun scripts/failure-modes.mjs check <subject>            查询命中（blocker 命中 exit 1）
//   bun scripts/failure-modes.mjs add --category X --pattern Y --lesson Z [--blocker]
//
// 用法（模块导入，流水线接入）:
//   import { loadFailureModes, checkFailureModes } from "./failure-modes.mjs"
//
// 数据存储五准则：只记录有复盘价值的失败（高价值），失败模式只增不删（可审计），
// 字段精简（简洁），不落敏感信息（安全）。

import { readFileSync, writeFileSync, existsSync } from "fs"
import { realpathSync } from "fs"
import { fileURLToPath } from "url"

const DEFAULT_PATH = "scripts/failure-modes.json"

/** 加载失败模式库。文件缺失时返回空库（不阻断流水线）。 */
export function loadFailureModes(path = DEFAULT_PATH) {
  if (!existsSync(path)) return []
  try {
    const data = JSON.parse(readFileSync(path, "utf8"))
    return Array.isArray(data.modes) ? data.modes : []
  } catch {
    return []
  }
}

/**
 * 查询命中的失败模式：subject（变更描述/工具名/文件路径）包含 pattern 关键词即命中。
 * 返回命中列表（可为空），由调用方决定告警或阻断。
 */
export function checkFailureModes(subject, modes) {
  const hits = []
  for (const m of modes) {
    if (typeof subject === "string" && subject.includes(m.pattern)) hits.push(m)
  }
  return hits
}

/** 追加一条失败模式（CLI add 用）。 */
function addFailureMode({ category, pattern, lesson, blocker }) {
  const modes = loadFailureModes()
  const id = `FM-${String(modes.length + 1).padStart(3, "0")}`
  modes.push({
    id,
    date: new Date().toISOString().slice(0, 10),
    category,
    pattern,
    lesson,
    blocker: Boolean(blocker),
  })
  writeFileSync(DEFAULT_PATH, JSON.stringify({ note: "RSI 失败模式库：历史自改进失败案例，作为训练数据与拦截规则，避免重复犯错（P1，对应 GYC-RSI-2026-002 §6.3）", modes }, null, 2) + "\n")
  console.log(`[failure-modes] 已追加：${id} ${pattern}`)
}

// ===== CLI 入口 =====
function isDirectRun() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectRun()) {
  const args = process.argv.slice(2)
  const cmd = args[0] ?? "list"

  if (cmd === "list") {
    const modes = loadFailureModes()
    console.log(`[failure-modes] 共 ${modes.length} 条：`)
    for (const m of modes) {
      console.log(`  ${m.id} [${m.category}]${m.blocker ? "（阻断）" : ""} ${m.pattern}`)
      console.log(`      ${m.lesson}`)
    }
    process.exit(0)
  }

  if (cmd === "check") {
    const subject = args.slice(1).join(" ")
    if (!subject) {
      console.error("[failure-modes] 用法：check <subject>")
      process.exit(1)
    }
    const hits = checkFailureModes(subject, loadFailureModes())
    if (hits.length === 0) {
      console.log(`[failure-modes] 无命中：${subject}`)
      process.exit(0)
    }
    for (const h of hits) {
      console.log(`  ⚠️ [${h.id}] ${h.pattern}${h.blocker ? "（阻断项）" : ""}`)
      console.log(`      ${h.lesson}`)
    }
    process.exit(hits.some((h) => h.blocker) ? 1 : 0)
  }

  if (cmd === "add") {
    const get = (key) => {
      const i = args.indexOf(`--${key}`)
      return i >= 0 && i + 1 < args.length ? args[i + 1] : null
    }
    const category = get("category")
    const pattern = get("pattern")
    const lesson = get("lesson")
    if (!category || !pattern || !lesson) {
      console.error("[failure-modes] 用法：add --category X --pattern Y --lesson Z [--blocker]")
      process.exit(1)
    }
    addFailureMode({ category, pattern, lesson, blocker: args.includes("--blocker") })
    process.exit(0)
  }

  console.error("[failure-modes] 未知命令，支持 list / check / add")
  process.exit(1)
}