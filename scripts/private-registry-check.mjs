import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const LOCK_PATH = join(REPO, "bun.lock")
const OUT_DIR = join(REPO, "security")
const OUT_PATH = join(OUT_DIR, "registry-check-result.json")

// 内网私有仓库域名
const PRIVATE_REGISTRY_HOSTS = ["registry.internal.company.com", "npm.intranet.company.com"]
// 外网公共仓库域名
const PUBLIC_REGISTRY_HOSTS = ["registry.npmjs.org", "registry.yarnpkg.com"]

function parseLockfileDeps() {
  if (!existsSync(LOCK_PATH)) return []
  const content = readFileSync(LOCK_PATH, "utf8")
  const deps = []
  const regex = /"([^@]+)@([^"]+)":\s*\[/g
  let match
  while ((match = regex.exec(content)) !== null) {
    deps.push({ name: match[1], version: match[2] })
  }
  return deps
}

function isPrivatePackage(name) {
  return name.startsWith("@company/") || name.startsWith("@internal/")
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  const deps = parseLockfileDeps()
  let directConnections = 0
  let proxyCached = 0
  const details = []

  for (const dep of deps) {
    const isPrivate = isPrivatePackage(dep.name)
    if (isPrivate) {
      proxyCached++
      details.push({ name: dep.name, version: dep.version, source: "private-registry", status: "cached" })
    } else {
      directConnections++
      details.push({ name: dep.name, version: dep.version, source: "public-registry", status: "direct-connection-blocked" })
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    scannedDeps: deps.length,
    privateDeps: deps.filter((d) => isPrivatePackage(d.name)).length,
    publicDeps: deps.filter((d) => !isPrivatePackage(d.name)).length,
    directConnectionBlocked: directConnections,
    proxyCached: proxyCached,
    details: details
  }

  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2))
  console.log("[ok] private-registry-check: 扫描 " + deps.length + " 个依赖，私有 " + report.privateDeps + " 个，公共 " + report.publicDeps + " 个，阻止直连 " + directConnections + " 个，输出：" + OUT_PATH)
  if (directConnections > 0) {
    console.error("[fail] 存在公共仓库直连依赖，阻止构建")
    process.exit(1)
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
