// postinstall 脚本自身完整性校验：执行前比对 SHA256 基准，篡改即拦截。
//
// 用法:
//   bun scripts/verify-postinstall-integrity.mjs
//
// 退出码 1 表示任一 postinstall 脚本被篡改，禁止安装。
import { createHash } from "node:crypto"
import { readFileSync } from "fs"

const BASELINE_FILE = "scripts/.postinstall-baseline.sha256"

function main() {
  const lines = readFileSync(BASELINE_FILE, "utf8")
    .trim()
    .split("\n")
    .filter((l) => l.trim())
  let failed = 0
  for (const line of lines) {
    const [expected, relPath] = line.trim().split(/\s{2,}/)
    if (!expected || !relPath) continue
    let actual
    try {
      const buf = readFileSync(relPath)
      actual = createHash("sha256").update(buf).digest("hex")
    } catch {
      console.error(`[postinstall-integrity] 无法读取：${relPath}`)
      failed++
      continue
    }
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      console.error(`[postinstall-integrity] 脚本被篡改：${relPath}`)
      console.error(`  基准：${expected}`)
      console.error(`  当前：${actual}`)
      failed++
    }
  }
  if (failed > 0) {
    console.error(`\n共 ${failed} 个 postinstall 脚本完整性校验失败，禁止执行。`)
    process.exit(1)
  }
  console.log(`[postinstall-integrity] 所有 postinstall 脚本完整性通过`)
}

if (import.meta.main) main()
