// 等保 8.1.4.8：会话库加密支持探测与准备。
//
// 运行：
//   bun run build:sqlcipher
//
// 行为：
// 1. 探测当前 Bun 内置 SQLite 是否为 SQLCipher 构建（PRAGMA cipher_version）；
// 2. 已启用 → 打印就绪信息并退出 0；
// 3. 未启用 → 打印三条可选路径（SQLCipher 构建 / better-sqlite3-multiple-ciphers /
//    应用层列加密）并以退出码 1 结束——fail-closed，不给出虚假合规状态。
//
// 说明：database.ts 在 GYCCODE_DB_KEY 存在时会应用 PRAGMA key 并校验 cipher_version，
// 非 SQLCipher 运行时直接拒绝启动。本脚本用于在部署前**提前**发现这一限制。

import { DatabaseSync } from "node:sqlite"
import os from "node:os"
import path from "node:path"
import fs from "node:fs"

const probe = (): { cipher: string | null } => {
  const tmp = path.join(os.tmpdir(), `gyc-sqlcipher-probe-${process.pid}.db`)
  try {
    const db = new DatabaseSync(tmp)
    try {
      const row = db.prepare("PRAGMA cipher_version").get() as { cipher_version?: string } | undefined
      return { cipher: row?.cipher_version ?? null }
    } finally {
      db.close()
      // Windows 上 close 后句柄可能仍被短暂锁定：清理失败不影响探测结论
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        // 忽略
      }
    }
  } catch (error) {
    console.error(`探测失败：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

const { cipher } = probe()
if (cipher) {
  console.log(`✓ 当前 SQLite 运行时已启用 SQLCipher（cipher_version=${cipher}）。`)
  console.log("  可直接设置 GYCCODE_DB_KEY 启用会话库加密；等保模式（GYC_COMPLIANCE_MODE=level3）可用。")
  process.exit(0)
}

console.error("✗ 当前 SQLite 运行时未启用 SQLCipher（无 cipher_version）。")
console.error("  等保三级要求会话库加密，请任选其一：")
console.error("  A) 改用带 SQLCipher 的 Bun/Node 构建后重跑本脚本；")
console.error("  B) 引入 better-sqlite3-multiple-ciphers 驱动并在 database.ts 路由（需适配 prepare/pragma API）；")
console.error("  C) 应用层列加密：对 message/part 的 data 字段用 DPAPI/AES 加密（改动面大）。")
console.error("  保留 GYCCODE_DB_KEY 未设置时程序以明文运行——不满足等保三级，请勿用于等保环境。")
process.exit(1)
