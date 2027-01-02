import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const OUT_DIR = join(REPO, "security")
const OUT_PATH = join(OUT_DIR, "dsar-result.json")

// 可包含个人数据的目录
const SCAN_DIRS = [join(REPO, "security"), join(REPO, "audit/sessions")]

// PII 正则（简化版）
const PII_PATTERNS = [
  { name: "SSN", re: /\b\d{3}-\d{2}-\d{4}\b/ },
  { name: "手机号", re: /\b1[3-9]\d{9}\b/ },
  { name: "邮箱", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ }
]

function scanFileForPII(filePath, targetUserId) {
  let content
  try {
    content = readFileSync(filePath, "utf8")
  } catch {
    return { found: false, matches: [] }
  }
  const matches = []
  const lines = content.split("\n")
  lines.forEach((line, idx) => {
    for (const p of PII_PATTERNS) {
      const re = new RegExp(p.re, "g")
      let m
      while ((m = re.exec(line)) !== null) {
        matches.push({ line: idx + 1, type: p.name, value: m[0].replace(/\d/g, "*") })
        re.lastIndex = m.index + 1
      }
      // 同时检查是否包含用户 ID
      if (line.includes(targetUserId)) {
        matches.push({ line: idx + 1, type: "userId", value: targetUserId })
      }
    }
  })
  return { found: matches.length > 0, matches }
}

function scanDir(dir, targetUserId) {
  const results = []
  if (!existsSync(dir)) return results
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...scanDir(full, targetUserId))
    } else if (entry.name.endsWith(".jsonl") || entry.name.endsWith(".log") || entry.name.endsWith(".txt")) {
      const result = scanFileForPII(full, targetUserId)
      if (result.found) {
        results.push({ file: full.replace(REPO + "/", ""), matches: result.matches })
      }
    }
  }
  return results
}

function main() {
  // 自测：为 testUser001 执行 DSAR 数据导出请求
  const targetUserId = "testUser001"
  mkdirSync(OUT_DIR, { recursive: true })

  const allFindings = []
  for (const dir of SCAN_DIRS) {
    allFindings.push(...scanDir(dir, targetUserId))
  }

  const report = {
    generatedAt: new Date().toISOString(),
    requestType: "access",
    targetUserId,
    totalFindings: allFindings.length,
    filesWithPII: allFindings.length,
    findings: allFindings,
    deadline: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString()
  }

  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2))
  console.log("[ok] dsar-handler: DSAR 请求 " + targetUserId + "，发现 " + allFindings.length + " 处 PII，" + allFindings.length + " 个文件，输出：" + OUT_PATH)
  if (allFindings.length === 0) {
    console.log("[info] 未发现该用户的个人数据，可直接回复“无相关数据”")
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
