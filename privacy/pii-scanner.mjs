import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const OUT_DIR = join(REPO, "security")
const SCAN_DIR = process.env.PII_SCAN_DIR || join(REPO, "src")
const OUT_PATH = join(OUT_DIR, "pii-scan-result.json")

const PII_PATTERNS = [
  { name: "SSN", re: /\b\d{3}-\d{2}-\d{4}\b/ },
  { name: "手机号", re: /\b1[3-9]\d{9}\b/ },
  { name: "银行账号", re: /\b\d{13,19}\b/ },
  { name: "护照号", re: /\b[A-Z]{1,2}\d{6,9}\b/ }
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
    for (const p of PII_PATTERNS) {
      const re = new RegExp(p.re, "g")
      let m
      while ((m = re.exec(line)) !== null) {
        findings.push({
          file: filePath.replace(REPO + "/", ""),
          line: idx + 1,
          type: p.name,
          value: m[0].replace(/\d/g, "*")
        })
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
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".js") || entry.name.endsWith(".tsx") || entry.name.endsWith(".jsx")) {
      results.push(...scanFile(full))
    }
  }
  return results
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  const results = scanDir(SCAN_DIR)
  const byType = {}
  for (const r of results) {
    if (!byType[r.type]) byType[r.type] = 0
    byType[r.type]++
  }
  const report = {
    generatedAt: new Date().toISOString(),
    scannedDir: SCAN_DIR,
    totalFindings: results.length,
    byType,
    findings: results.slice(0, 50)
  }
  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2))
  console.log("[ok] pii-scanner: 扫描 src/ 目录，发现 PII " + results.length + " 处，输出：" + OUT_PATH)
  for (const [type, count] of Object.entries(byType)) {
    console.log("  - " + type + ": " + count + " 处")
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
