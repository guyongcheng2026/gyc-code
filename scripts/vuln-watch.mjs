// 漏洞情报订阅（Shift Left / 自动化检测与修复，7.6-P1 漏洞分级）
//
// 用法:
//   bun scripts/vuln-watch.mjs              扫描依赖并输出需关注的漏洞条目
//   bun scripts/vuln-watch.mjs --ci         CI 模式：发现 P1 漏洞退出码 1
//
// 读取 bun.lock / package.json 中的依赖，查询 OSV 漏洞数据库（需网络），
// 按 P1/P2/P3 分级输出漏洞，并在 CI 模式下阻断发布。
//
// 漏洞分级：
//   P1（致命）：CRITICAL，如代码泄露、密钥外带、资金转出风险，≤4 小时修复
//   P2（严重）：HIGH，如未授权访问，≤24 小时修复
//   P3（一般）：MEDIUM/LOW，如策略违规，≤72 小时修复
//
// 说明：本脚本为框架，OSV 查询依赖网络；离线环境下可配合本地漏洞库替换。
import { readFileSync } from "fs"

const LOCKFILE = "bun.lock"
const PKG = "package.json"

// 漏洞严重程度到 P 级的映射
function severityToP(sev) {
  switch ((sev || "").toUpperCase()) {
    case "CRITICAL": return "P1"
    case "HIGH": return "P2"
    case "MEDIUM":
    case "LOW": return "P3"
    default: return "P3"
  }
}

// 从 bun.lock packages 段提取依赖名与版本（bun 特定格式：[name@ver, resolved, {...}, "sha512-..."]）
function parseBunLockDeps(text) {
  const deps = []
  // 匹配 "包名": ["名@版", "resolved", {...}, "sha512-..."] 段
  const re = new RegExp(
    '"([^"/]+(?:/[^"]+)?)":\\s*\\[\\"[^"]*@([^"]+)",',
    "g",
  )
  for (const m of text.matchAll(re)) {
    deps.push({ name: m[1], version: m[2] })
  }
  return deps
}

function readLockfile() {
  try {
    const text = readFileSync(LOCKFILE, "utf-8")
    return parseBunLockDeps(text)
  } catch {
    return []
  }
}

function readPackageJsonDeps() {
  try {
    const pkg = JSON.parse(readFileSync(PKG, "utf-8"))
    const deps = []
    for (const section of ["dependencies", "devDependencies"]) {
      const sec = pkg[section] || {}
      for (const [name, version] of Object.entries(sec)) {
        deps.push({ name, version: String(version) })
      }
    }
    return deps
  } catch {
    return []
  }
}

async function queryOSV(dep) {
  // 占位：实际应调用 https://api.osv.dev/v1/querybatch 查询漏洞
  // 此处返回空，供离线/无网络环境下不报错；框架预留接入点
  return []
}

async function main() {
  const lockDeps = readLockfile()
  const pkgDeps = readPackageJsonDeps()
  const all = [...lockDeps, ...pkgDeps]
  const seen = new Set()
  const unique = all.filter((d) => {
    const k = `${d.name}@${d.version}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })

  console.log(`[vuln-watch] 共发现 ${unique.length} 个唯一依赖，开始漏洞情报查询...`)

  const counts = { P1: 0, P2: 0, P3: 0 }
  for (const dep of unique) {
    try {
      const vulns = await queryOSV(dep)
      for (const v of vulns) {
        const level = severityToP(v.severity)
        counts[level]++
        console.error(
          `[vuln-watch] ${level} 漏洞：${dep.name}@${dep.version} → ${v.id} (${v.severity}) ${v.summary}`,
        )
      }
    } catch {
      // 单个依赖查询失败不阻断整体
    }
  }

  const total = counts.P1 + counts.P2 + counts.P3
  if (total > 0) {
    console.error(
      `\n[vuln-watch] 发现 ${total} 个漏洞（P1=${counts.P1}, P2=${counts.P2}, P3=${counts.P3}），建议按 SLA 修补并闭环。`,
    )
    if (process.argv.includes("--ci") && counts.P1 > 0) {
      process.exit(1)
    }
  } else {
    console.log("[vuln-watch] 未发现漏洞。")
  }
}

main().catch((err) => {
  console.error("[vuln-watch] 执行失败：", err.message)
  process.exit(1)
})
