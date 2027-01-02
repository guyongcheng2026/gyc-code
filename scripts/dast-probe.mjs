import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const OUT_DIR = join(REPO, "security")
const OUT_PATH = join(OUT_DIR, "dast-results.json")

// 常见注入模式：用户输入直接拼接到敏感操作
const INJECTION_PATTERNS = [
  { name: "SQL 拼接注入", re: /(query|execute|run)\s*\(\s*["'`][^"'`]*\$\{|\+\s*req\./i, severity: "High" },
  { name: "命令注入", re: /(exec|spawn|child_process)\s*\([^)]*req\./i, severity: "High" },
  { name: "XSS 直接输出", re: /(innerHTML|outerHTML|document\.write)\s*=\s*[^;]*req\./i, severity: "High" },
  { name: "路径遍历", re: /(fs\.(readFile|writeFile|unlink|rename)|path\.join)\s*\([^)]*req\./i, severity: "High" },
  { name: "SQL 参数化缺失", re: /(SELECT|INSERT|UPDATE|DELETE)\s+[^;]*\+[^;]*req\./i, severity: "Medium" }
]

function scanFile(filePath) {
  let content
  try {
    content = readFileSync(filePath, "utf8")
  } catch {
    return []
  }
  const results = []
  const lines = content.split("\n")
  lines.forEach((line, idx) => {
    for (const p of INJECTION_PATTERNS) {
      if (p.re.test(line)) {
        results.push({
          file: filePath.replace(REPO + "/", ""),
          line: idx + 1,
          code: line.trim().slice(0, 120),
          pattern: p.name,
          severity: p.severity
        })
      }
    }
  })
  return results
}

function scanDir(dir) {
  const results = []
  const entries = existsSync(dir) ? require("node:fs").readdirSync(dir, { withFileTypes: true }) : []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!entry.name.includes("node_modules") && !entry.name.includes("dist") && !entry.name.includes(".git")) {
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
  const srcDir = join(REPO, "src")
  const results = scanDir(srcDir)
  const high = results.filter((r) => r.severity === "High")
  const report = {
    generatedAt: new Date().toISOString(),
    scannedDir: "src/",
    totalFindings: results.length,
    highFindings: high.length,
    findings: results
  }
  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2))
  console.log("[ok] dast-probe: 扫描 src/ 目录，发现 " + results.length + " 个潜在注入点，其中 High " + high.length + " 个，输出：" + OUT_PATH)
  if (high.length > 0) {
    console.log("[warn] High 危险发现：")
    for (const h of high) {
      console.log("  - " + h.file + ":" + h.line + " " + h.pattern + " (" + h.severity + ")")
    }
    process.exit(1)
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
