import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const OUT_DIR = join(REPO, "security")
const OUT_PATH = join(OUT_DIR, "secret-scan-result.json")

// 秘密扫描规则
const SECRET_PATTERNS = [
  { name: "AWS Access Key", re: /AKIA[0-9A-Z]{16}/ },
  { name: "AWS Secret Key", re: /[0-9a-zA-Z/+]{40}/ },
  { name: "GitHub Token", re: /ghp_[0-9a-zA-Z]{36}/ },
  { name: "Generic API Key", re: /[a-zA-Z0-9_-]{32,}/ },
  { name: "Private Key", re: /-----BEGIN (RSA|EC|DSA|OPENSSH) PRIVATE KEY-----/ },
  { name: "Database Password", re: /(password|passwd|pwd)\s*[:=]\s*["']?[^\s"']{6,}["']?/i },
  { name: "Connection String", re: /(mongodb|mysql|postgres|redis):\/\/[^\s]+/i }
]

function scanFile(filePath) {
  let content
  try {
    content = readFileSync(filePath, "utf8")
  } catch {
    return []
  }
  const findings = []
  const lines = content.split("\n")
  lines.forEach((line, idx) => {
    for (const p of SECRET_PATTERNS) {
      const re = new RegExp(p.re, "g")
      let m
      while ((m = re.exec(line)) !== null) {
        findings.push({
          file: filePath.replace(REPO + "/", ""),
          line: idx + 1,
          type: p.name,
          value: m[0].replace(/[^\s]/g, "*")
        })
        re.lastIndex = m.index + 1
      }
    }
  })
  return findings
}

function scanDir(dir) {
  const results = []
  const entries = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!entry.name.includes("node_modules") && !entry.name.includes("dist") && !entry.name.includes(".git") && !entry.name.includes("security")) {
        results.push(...scanDir(full))
      }
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".js") || entry.name.endsWith(".tsx") || entry.name.endsWith(".jsx") || entry.name.endsWith(".json") || entry.name.endsWith(".env")) {
      results.push(...scanFile(full))
    }
  }
  return results
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  const results = scanDir(join(REPO, "src"))
  const byType = {}
  for (const r of results) {
    if (!byType[r.type]) byType[r.type] = 0
    byType[r.type]++
  }
  const report = {
    generatedAt: new Date().toISOString(),
    scannedDir: "src/",
    totalFindings: results.length,
    blockedCount: results.length,
    byType,
    findings: results.slice(0, 50)
  }
  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2))
  console.log("[ok] secret-scan: 扫描 src/ 目录，发现秘密 " + results.length + " 处，输出：" + OUT_PATH)
  for (const [type, count] of Object.entries(byType)) {
    console.log("  - " + type + ": " + count + " 处")
  }
  if (results.length > 0) {
    console.error("[fail] 发现硬编码秘密，阻止提交")
    process.exit(1)
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
