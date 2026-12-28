// SAST 高危模式扫描（Shift Left）：在生成代码 / 打包发布前自动拦截
// SQL 注入、命令注入、硬编码凭证、路径穿越、XXE 五类模式。
//
// 用法:
//   bun scripts/sast-scan.mjs              检查整个 src
//   bun scripts/sast-scan.mjs <file...>  检查指定文件
//
// 检出任一命中时退出码 1，输出 文件:行号。宁缺毋滥，只收实锤模式。
import { readFileSync, readdirSync, statSync } from "fs"
import { join, extname, relative } from "path"

// 相对路径基准固定为当前工作目录；不能取 argv[2]（传文件参数时它是文件路径）
const ROOT = process.cwd()
const CHECK_EXTS = new Set([".ts", ".tsx", ".mjs", ".cjs", ".js"])
const SKIP_DIRS = new Set([
  "node_modules", "dist", "gen", ".gen", "generated", "webapp", ".git",
])

const isTestFile = (p) => /\.test\.tsx?$/.test(p)
const isGeneratedFile = (p) => /\.gen\.tsx?$/.test(p)

const USER_INPUT = /(req\.|params\.|body\.|query\.|argv\[)/
const EXTERNAL_INTERP = /\$\{[^}]*(?:req\.|params\.|body\.|query\.|argv\[)[^}]*\}/
const EXTERNAL_CONCAT = /["'`]\s*\+\s*(?:req\.|params\.|body\.|query\.|argv\[)/

export function checkSource(text, options = {}) {
  const hits = []
  const lines = text.split("\n")

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trimStart()

    // 跳过注释行（降噪）
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue

    // ---------- 1. SQL 注入 ----------
    // 仅当 SQL 接口直接拼接外部输入（模板插值/字符串拼接）才报，避免把普通
    // 内部变量插值（如 sql.raw(`PRAGMA key='${escapedKey}'`)）误报成注入。
    if (
      /\b(sql\.raw|sql\.unsafe|db\.(query|run|all|get|values|exec)|\.query\(|\.exec\()/.test(line) &&
      (EXTERNAL_INTERP.test(line) || EXTERNAL_CONCAT.test(line))
    ) {
      hits.push({ line: i + 1, rule: "SQL 注入：用户输入拼接进查询", text: trimmed })
      continue
    }

    // ---------- 2. 命令注入 ----------
    // spawn/exec/execSync 显式开启 shell: true 且伴随用户输入变量
    if (
      /\b(spawn|exec|execSync|execFile|child_process)\b/.test(line) &&
      /\bshell\s*:\s*true\b/.test(line) &&
      USER_INPUT.test(line)
    ) {
      hits.push({ line: i + 1, rule: "命令注入：外部输入拼进 shell 执行（shell: true）", text: trimmed })
      continue
    }

    // ---------- 3. 硬编码凭证 ----------
    // 明文密钥前缀：sk- / AKIA / ghp_ / github_pat_
    if (
      /\b(sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/.test(line)
    ) {
      hits.push({ line: i + 1, rule: "硬编码凭证：疑似泄露的密钥前缀", text: trimmed })
      continue
    }

    // 密钥字段明文赋值：password / secret / apiKey / accessKey / token = "长字符串"
    if (
      /\b(api[_-]?key|secret|password|passwd|access[_-]?key|private[_-]?key|auth[_-]?token)\s*[:=]\s*["'][A-Za-z0-9_\-]{16,}["']/.test(line)
    ) {
      hits.push({ line: i + 1, rule: "硬编码凭证：密钥字段明文赋值", text: trimmed })
      continue
    }

    // ---------- 4. 路径穿越 ----------
    // 文件系统操作直接拼接/插值外部请求输入；不再把任意 input.*/params.* 内部
    // 对象（已有围栏校验的 canonical path 等）一概判为穿越，否则全仓误报 30+。
    if (
      /\b(readFile|writeFile|appendFile|copyFile|rename|unlink|mkdir|readdir|stat|lstat|realpath|open|createReadStream|createWriteStream|path\.join|path\.resolve)\b/.test(line) &&
      (EXTERNAL_INTERP.test(line) || EXTERNAL_CONCAT.test(line) || /\bpath\.(join|resolve)\([^)]*(?:req\.|body\.|query\.|argv\[)/.test(line))
    ) {
      // 紧邻几行内若已有围栏/规范化校验（contains/realpath/basename/normalize），不误报
      const nearby = lines.slice(i, i + 4).join("\n")
      if (/\b(contains|realpath|safeResolve|isInside|startsWith|normalize)\b/.test(nearby)) continue
      hits.push({ line: i + 1, rule: "路径穿越：未校验的用户输入拼进文件路径", text: trimmed })
      continue
    }

    // ---------- 5. XXE 注入 ----------
    // XML 外部实体：DOCTYPE / ENTITY / SYSTEM 等可导致本地文件读取或 SSRF
    if (
      /<!DOCTYPE\s+[\s\S]*?\[/i.test(line) ||
      /<!ENTITY\s+[\s\S]*?\bSYSTEM\b/i.test(line) ||
      /xmlExternalEntity/i.test(line)
    ) {
      hits.push({ line: i + 1, rule: "XXE 注入：XML 外部实体声明可能导致本地文件读取或 SSRF", text: trimmed })
      continue
    }
  }

  return hits
}

function checkFile(absPath) {
  let text
  try {
    text = readFileSync(absPath, "utf-8")
  } catch {
    return []
  }
  if (isTestFile(absPath) || isGeneratedFile(absPath)) return []
  return checkSource(text).map(
    (h) => `${relative(ROOT, absPath).replace(/\\/g, "/")}:${h.line} [${h.rule}] ${h.text}`,
  )
}

function walk(dir, acc = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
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

if (import.meta.main) {
  const args = process.argv.slice(2)
  const files = args.length
    ? args.filter((f) => { try { return statSync(f).isFile() } catch { return false } })
    : walk(join(ROOT, "src"))

  const hits = files.flatMap((f) => checkFile(f))
  if (hits.length) {
    console.error(`\n[sast-scan] 检出 ${hits.length} 处高危模式（禁止提交/发布）：`)
    for (const h of hits) console.error(`  ${h}`)
    process.exit(1)
  }
  console.log(`[sast-scan] ${files.length} 个文件检查通过`)
}
