// bun.lock 完整性校验：发布前比对 lockfile SHA256 基准，篡改即拦截。
//
// 用法:
//   bun scripts/lockfile-verify.mjs
//
// 退出码 1 表示 lockfile 已被篡改或基准缺失，禁止发布。
import { createHash } from "node:crypto"
import { readFileSync } from "fs"

const BASELINE_FILE = "scripts/.lockfile-baseline.sha256"
const LOCKFILE = "bun.lock"

function main() {
  let baseline
  try {
    baseline = readFileSync(BASELINE_FILE, "utf8").trim().split(/\s+/)[0]
  } catch {
    console.error(`[lockfile-verify] 基准文件缺失：${BASELINE_FILE}，请先生成基准。`)
    process.exit(1)
  }

  let current
  try {
    const buf = readFileSync(LOCKFILE)
    current = createHash("sha256").update(buf).digest("hex")
  } catch {
    console.error(`[lockfile-verify] 无法读取 ${LOCKFILE}`)
    process.exit(1)
  }

  if (current.toLowerCase() !== baseline.toLowerCase()) {
    console.error(`[lockfile-verify] bun.lock 完整性校验失败：`)
    console.error(`  基准：${baseline}`)
    console.error(`  当前：${current}`)
    console.error(`\n bun.lock 已被篡改或意外修改，禁止发布。如为合法更新，请重新生成基准：`)
    console.error(`   (Get-FileHash bun.lock -Algorithm SHA256).Hash > scripts/.lockfile-baseline.sha256`)
    process.exit(1)
  }
  console.log(`[lockfile-verify] bun.lock 完整性通过（sha256=${current}）`)
}

if (import.meta.main) main()
