import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const LOCK_PATH = join(REPO, "bun.lock")
const OUT_DIR = join(REPO, "security")
const OUT_PATH = join(OUT_DIR, "blocked-dependencies.json")

// 已知高风险依赖白名单（按包名）：版本号 => 风险原因
// 这里可按需扩展，参考 CVE/CNNVD 漏洞库
const KNOWN_VULN_MAP = {
  "lodash": ["4.17.20", "4.17.19", "4.17.15"],
  "minimist": ["1.2.3", "1.2.2"],
  "yaml": ["2.2.1", "2.2.0"],
  "serialize-javascript": ["5.0.1", "5.0.0"],
  "trim": ["1.0.1", "1.0.0"],
  "knex": ["0.21.15", "0.21.14"],
  "bl": ["4.0.3", "4.0.2", "3.0.1"],
  "elliptic": ["6.5.3", "6.5.2", "6.5.1"],
  "js-yaml": ["3.13.1", "3.13.0"],
  "node-forge": ["1.3.0", "1.2.1", "1.0.7"],
  "jquery": ["3.5.0", "3.4.1", "3.4.0"],
  "moment": ["2.29.1", "2.29.0"],
  "handlebars": ["4.7.7", "4.7.6"],
  "ejs": ["3.1.6", "3.1.5"]
}

function parseLockfile() {
  if (!existsSync(LOCK_PATH)) return []
  const content = readFileSync(LOCK_PATH, "utf8")
  const deps = []
  // bun.lock 格式：每个包条目形如：
  // "package-name@version": [...]
  const regex = /"([^@]+)@([^"]+)":\s*\[/g
  let match
  while ((match = regex.exec(content)) !== null) {
    deps.push({ name: match[1], version: match[2] })
  }
  return deps
}

function scoreDep(dep) {
  let score = 10
  const reasons = []

  // 已知漏洞版本直接扣到 0
  const vulnVersions = KNOWN_VULN_MAP[dep.name]
  if (vulnVersions && vulnVersions.includes(dep.version)) {
    score = 0
    reasons.push("已知漏洞版本：" + dep.version)
  }

  // 版本号为 0.x 视为不稳定，扣 2 分
  if (/^0\./.test(dep.version)) {
    score = Math.max(score - 2, 0)
    reasons.push("版本为 0.x（不稳定）：" + dep.version)
  }

  return { dep, score, reasons }
}

function main() {
  const deps = parseLockfile()
  const results = deps.map(scoreDep)
  const blocked = results.filter((r) => r.score < 7).map((r) => ({
    name: r.dep.name,
    version: r.dep.version,
    score: r.score,
    reasons: r.reasons
  }))

  mkdirSync(OUT_DIR, { recursive: true })
  writeFileSync(OUT_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    totalScanned: results.length,
    blockedCount: blocked.length,
    blocked: blocked
  }, null, 2))

  console.log("[ok] dependency-score: 扫描 " + results.length + " 个依赖，" + blocked.length + " 个高风险被拦截，输出：" + OUT_PATH)
  if (blocked.length > 0) {
    console.log("[warn] 高风险依赖列表：")
    for (const b of blocked) {
      console.log("  - " + b.name + "@" + b.version + " (score=" + b.score + ") " + b.reasons.join(", "))
    }
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
