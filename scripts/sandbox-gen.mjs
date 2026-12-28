// 模型输出沙箱（Shift Left / 防 AI 渗透）
//
// 生成的代码在交付用户前，先在隔离环境中进行语法与安全检查，
// 确认无误后再交付，避免模型输出成为注入入口。
//
// 用法:
//   bun scripts/sandbox-gen.mjs <file...>    检查指定生成的代码文件
//   bun scripts/sandbox-gen.mjs --dir <dir>  检查目录下所有代码文件
//
// 退出码 1 表示存在高危模式，禁止交付。
import { readFileSync, readdirSync, statSync } from "fs"
import { join, extname, relative } from "path"
import { checkSource as sastCheckSource } from "./sast-scan.mjs"

const CHECK_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"])

const SYNTAX_RE = /(^|\s)(export\s+)?(const|let|var|function|class|interface|type|import|async|await)\b/

/** 语法基线检查：是否包含基本的 JS/TS 语法结构，排除纯注入文本 */
function syntaxBaselineOk(text) {
  // 极简语法兜底：包含常见语法关键字或声明，视为可交付代码片段
  return SYNTAX_RE.test(text) || text.trim().length === 0
}

/** 对单段文本做沙箱检查，返回 { ok, hits } */
export function sandboxCheck(text, fileName = "<input>") {
  const hits = []

  // 1. 语法基线：非空内容应包含基本语法结构，避免纯自然语言注入被当作代码交付
  if (text.trim().length > 0 && !syntaxBaselineOk(text)) {
    hits.push({ line: 1, rule: "沙箱：生成内容不含可识别代码语法，疑似注入文本", text: text.slice(0, 80) })
  }

  // 2. SAST 高危模式检查
  const sastHits = sastCheckSource(text)
  for (const h of sastHits) {
    hits.push({ line: h.line, rule: h.rule, text: h.text })
  }

  return { ok: hits.length === 0, hits }
}

function checkFile(absPath) {
  let text
  try {
    text = readFileSync(absPath, "utf-8")
  } catch {
    return []
  }
  const { ok, hits } = sandboxCheck(text, absPath)
  if (ok) return []
  return hits.map(
    (h) => `${relative(process.cwd(), absPath).replace(/\\/g, "/")}:${h.line} [${h.rule}] ${h.text}`,
  )
}

function walk(dir, acc = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith(".")) continue
    const p = join(dir, ent.name)
    if (ent.isDirectory()) {
      walk(p, acc)
    } else if (CHECK_EXTS.has(extname(ent.name))) {
      acc.push(p)
    }
  }
  return acc
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  let files = []
  let dirMode = false
  for (const a of args) {
    if (a === "--dir") dirMode = true
    else if (dirMode) {
      try {
        files = files.concat(walk(a))
        dirMode = false
      } catch {
        // ignore
      }
    } else {
      try {
        if (statSync(a).isFile()) files.push(a)
      } catch {
        // ignore
      }
    }
  }

  const hits = files.flatMap((f) => checkFile(f))
  if (hits.length) {
    console.error(`\n[sandbox-gen] 检出 ${hits.length} 处高危模式，禁止交付生成代码：`)
    for (const h of hits) console.error(`  ${h}`)
    process.exit(1)
  }
  console.log(`[sandbox-gen] ${files.length} 个文件沙箱检查通过，可安全交付。`)
}
