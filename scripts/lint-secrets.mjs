// 硬编码密钥与敏感连接串扫描（Shift Left）：在生成代码 / 提交前拦截
// 明文写入仓库的密钥、Token、数据库连接串等。
//
// 用法:
//   bun scripts/lint-secrets.mjs              检查整个仓库（排除 node_modules/dist/.git）
//   bun scripts/lint-secrets.mjs <file...>  检查指定文件
//
// 检出任一命中时退出码 1，输出 文件:行号。
import { readFileSync, readdirSync, statSync } from "fs"
import { join, extname, relative } from "path"

// 相对路径基准固定为当前工作目录；不能取 argv[2]（传文件参数时它是文件路径）
const ROOT = process.cwd()
const SCAN_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".jsonc", ".env", ".toml", ".yaml", ".yml", ".ini", ".cfg"])
const SKIP_DIRS = new Set(["node_modules", "dist", "gen", ".gen", "generated", "webapp", ".git", ".next", ".turbo", "coverage"])
const SKIP_FILES = new Set(["bun.lock", "package-lock.json", "yarn.lock"])
const isTestFile = (p) => /\.test\.tsx?$/.test(p)

// 明文密钥前缀：sk- / AKIA / ghp_ / github_pat_ / xoxb- 等
const SECRET_PREFIX_RE = /\b(sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xoxb-[A-Za-z0-9]{20,})\b/

// 密钥字段明文赋值：password / secret / apiKey / accessKey / token = "长字符串"
const SECRET_ASSIGN_RE = /\b(api[_-]?key|secret|password|passwd|access[_-]?key|private[_-]?key|auth[_-]?token|session[_-]?secret)\s*[:=]\s*["'][A-Za-z0-9_\-]{16,}["']/

// 明文数据库连接串：postgres:// / mysql:// / mongodb:// / redis:// / mysql2:// 等带用户名密码
const DB_CONN_RE = /\b(postgres(?:ql)?|mysql|mongodb|redis|mysql2|mssql):\/\/[^"'\\\s]+:[^"'\\\s]+@/

// 个人身份信息（PII）：SSN / 手机号 / 银行账号 / 护照号等明文写入
const PII_RE = /\b(SSN|社会保障号|身份证|手机号|银行账号|护照号|passport|credit.?card|信用卡)\s*[:=]\s*["'][A-Za-z0-9\-]{6,}["']/i

export function checkSource(text, isSecretTest = false) {
  const hits = []
  const lines = text.split("\n")

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trimStart()

    // 跳过注释行
    if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) continue

    // 密钥前缀：安全自测脚本中的伪造密钥（expectBlocked 测试夹具）不视为泄露
    if (SECRET_PREFIX_RE.test(line)) {
      if (isSecretTest) continue
      hits.push({ line: i + 1, rule: "硬编码凭证：疑似泄露的密钥前缀", text: trimmed })
      continue
    }

    // 密钥字段明文赋值
    if (SECRET_ASSIGN_RE.test(line)) {
      hits.push({ line: i + 1, rule: "硬编码凭证：密钥字段明文赋值", text: trimmed })
      continue
    }

    // 明文数据库连接串
    if (DB_CONN_RE.test(line)) {
      hits.push({ line: i + 1, rule: "敏感信息泄露：明文数据库连接串（含用户名密码）", text: trimmed })
      continue
    }

    // 个人身份信息（PII）
    if (PII_RE.test(line)) {
      hits.push({ line: i + 1, rule: "敏感信息泄露：个人身份信息（PII）明文写入", text: trimmed })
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
  const rel = relative(ROOT, absPath).replace(/\\/g, "/")
  if (SKIP_FILES.has(rel) || isTestFile(rel)) return []
  // 含 expectBlocked 的安全自测脚本，其伪造密钥用于验证拦截逻辑，不视为泄露
  const isSecretTest = /expectBlocked/.test(text)
  return checkSource(text, isSecretTest).map(
    (h) => `${rel}:${h.line} [${h.rule}] ${h.text}`,
  )
}

function walk(dir, acc = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith(".")) continue
    const p = join(dir, ent.name)
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue
      walk(p, acc)
    } else if (SCAN_EXTS.has(extname(ent.name))) {
      acc.push(p)
    }
  }
  return acc
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const files = args.length
    ? args.filter((f) => { try { return statSync(f).isFile() } catch { return false } })
    : walk(ROOT)

  const hits = files.flatMap((f) => checkFile(f))
  if (hits.length) {
    console.error(`\n[lint-secrets] 检出 ${hits.length} 处硬编码敏感信息（禁止提交）：`)
    for (const h of hits) console.error(`  ${h}`)
    process.exit(1)
  }
  console.log(`[lint-secrets] ${files.length} 个文件检查通过`)
}
