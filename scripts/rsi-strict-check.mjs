#!/usr/bin/env node
// RSI 阶段 2：tsconfig strict 增量启用（rsi-strict-check.mjs）
//
// 目标：对新增/修改的文件启用 tsconfig strict 检查，旧文件沿用基线，
// 避免一次性开启 strict 导致存量报错阻塞提交。
//
// 保护路径（permission/audit/kms/credential）由 lint-boundary 拦截，此处不重复检查。
//
// 用法:
//   bun scripts/rsi-strict-check.mjs                    检查当前改动（相对 HEAD）
//   bun scripts/rsi-strict-check.mjs --update-baseline  将当前合规文件写入基线
//
// 环境变量:
//   GYCCODE_STRICT_BASELINE   基线文件路径（默认 scripts/strict-index-baseline.txt）

import { execSync, spawnSync } from "child_process"
import { readFileSync, writeFileSync, existsSync } from "fs"
import { join } from "path"

const BASELINE_PATH = process.env.GYCCODE_STRICT_BASELINE || "scripts/strict-index-baseline.txt"
const TMP_CONFIG = "tsconfig.rsi-strict.inc.json"

function readBaseline() {
  if (!existsSync(BASELINE_PATH)) return new Set()
  return new Set(readFileSync(BASELINE_PATH, "utf8").split("\n").map((l) => l.trim()).filter(Boolean))
}

function getChangedFiles() {
  try {
    const out = execSync("git diff HEAD --name-only", { encoding: "utf8" })
    return out.trim().split("\n").filter(Boolean).filter((f) => /\.(ts|tsx)$/.test(f) && f.startsWith("src/"))
  } catch {
    return []
  }
}

function writeTempConfig(files) {
  const config = {
    extends: "./tsconfig.json",
    compilerOptions: { strict: true, noEmit: true },
    include: files,
    exclude: ["./src/webapp/**"],
  }
  writeFileSync(TMP_CONFIG, JSON.stringify(config, null, 2))
}

function runStrictCheck(files) {
  if (files.length === 0) return { ok: true, files: [] }
  writeTempConfig(files)
  const result = spawnSync("bun", ["run", "tsc", "--noEmit", "-p", TMP_CONFIG], {
    encoding: "utf8",
    cwd: process.cwd(),
  })
  const ok = result.status === 0
  return { ok, files, output: (result.stdout || "") + (result.stderr || "") }
}

function main() {
  const args = process.argv.slice(2)
  const updateBaseline = args.includes("--update-baseline")

  const baseline = readBaseline()
  const changed = getChangedFiles()
  const toCheck = changed.filter((f) => !baseline.has(f))

  if (toCheck.length === 0) {
    console.log("[rsi-strict-check] 无需检查的新增/修改文件")
    process.exit(0)
  }

  console.log(`[rsi-strict-check] strict 检查 ${toCheck.length} 个新增/修改文件：`)
  for (const f of toCheck) console.log(`  ${f}`)

  const result = runStrictCheck(toCheck)
  if (result.ok) {
    console.log(`[rsi-strict-check] 严格模式检查通过`)
    if (updateBaseline) {
      const all = [...baseline, ...toCheck].sort()
      writeFileSync(BASELINE_PATH, all.join("\n") + "\n")
      console.log(`[rsi-strict-check] 基线已更新：${BASELINE_PATH} (${all.length} 个文件)`)
    }
    process.exit(0)
  } else {
    console.error(`[rsi-strict-check] 严格模式检查失败：`)
    console.error(result.output)
    process.exit(1)
  }
}

main()