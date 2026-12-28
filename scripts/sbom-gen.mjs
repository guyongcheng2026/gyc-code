// SBOM 生成（软件物料清单，7.4-P0）
//
// 用法:
//   bun scripts/sbom-gen.mjs                    输出到 stdout
//   bun scripts/sbom-gen.mjs --out sbom.json    写入文件
//
// 生成 CycloneDX 1.2 格式的 SBOM，覆盖 gyccode 全部依赖（dependencies + devDependencies）。
// 用于供应链安全审计与漏洞匹配（CVE/CNNVD）。
import { readFileSync, writeFileSync, existsSync } from "fs"
import { join } from "path"

const ROOT = process.cwd()
const PKG_PATH = join(ROOT, "package.json")
const LOCK_PATH = join(ROOT, "bun.lock")

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf-8"))
}

// 从 bun.lock packages 段提取依赖：[名@版, resolved, {...}, "sha512-..."]
function parseBunLockDeps(text) {
  const deps = new Map()
  const re = new RegExp(
    '"([^"/]+(?:/[^"]+)?)":\\s*\\[\\"[^"]*@([^"]+)",\\s*\\"([^"]+)"',
    "g",
  )
  for (const m of text.matchAll(re)) {
    deps.set(m[1], { version: m[2], resolved: m[3] })
  }
  return deps
}

function main() {
  const pkg = readJson(PKG_PATH)
  const lockText = existsSync(LOCK_PATH) ? readFileSync(LOCK_PATH, "utf-8") : ""
  const lockDeps = parseBunLockDeps(lockText)

  const allDeps = new Map()
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const sec = pkg[section] || {}
    for (const [name, version] of Object.entries(sec)) {
      const lockInfo = lockDeps.get(name) || {}
      allDeps.set(name, {
        name,
        requestedVersion: version,
        resolvedVersion: lockInfo.version || version,
        resolved: lockInfo.resolved || "",
      })
    }
  }

  const components = Array.from(allDeps.values()).map((d) => ({
    type: "library",
    name: d.name,
    version: d.resolvedVersion,
    licenses: [{ license: { id: "NOASSERTION" } }],
    ...(d.resolved ? { externalReferences: [{ type: "url", url: d.resolved }] } : {}),
  }))

  const sbom = {
    "$schema": "http://cyclonedx.org/schema/cyclonedx-1.2.schema.json",
    "bomFormat": "CycloneDX",
    "specVersion": "1.2",
    "version": 1,
    "metadata": {
      "timestamp": new Date().toISOString(),
      "tools": [{ name: "gyc-sbom-gen", version: "1.0.0" }],
      "component": {
        "type": "application",
        "name": pkg.name ?? "gyc-code",
        "version": pkg.version ?? "1.0.0",
      },
    },
    "components": components,
  }

  const out = JSON.stringify(sbom, null, 2)
  const outArg = process.argv.indexOf("--out")
  if (outArg !== -1 && process.argv[outArg + 1]) {
    writeFileSync(process.argv[outArg + 1], out, { encoding: "utf8" })
    console.log(`[sbom-gen] SBOM 已写入：${process.argv[outArg + 1]}（${components.length} 个组件）`)
  } else {
    process.stdout.write(out)
  }
}

try {
  main()
} catch (err) {
  console.error("[sbom-gen] 失败：", err?.message ?? err)
  process.exit(1)
}
