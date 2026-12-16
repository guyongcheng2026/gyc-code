#!/usr/bin/env node
// gyc-code 鸿蒙 PC（HarmonyOS PC 6.1+）环境预检脚本
//
// 用途：在鸿蒙 PC 终端里跑 `node scripts/verify-ohos-env.mjs`，
// 一次性回答 gyc-code 能否运行、哪些能力可用/降级。
// 纯 Node 标准库实现，零第三方依赖，可在任何平台无害运行（win/mac 输出同样有效）。
//
// 检查项与 gyc 的对应关系：
//   1. Node ≥22.5        —— node:sqlite 是存储层硬依赖（src/core/database/sqlite.node.ts:1）
//   2. node:sqlite 实测   —— DatabaseSync 内存建表查询
//   3. 平台/架构/libc     —— 原生模块平台包名拼接依据（watcher.ts:30 同款规则）
//   4. 原生模块四件套     —— opentui/koffi/node-pty/parcel-watcher 平台包可解析性
//   5. 终端与 shell       —— TTY、TERM、$SHELL、mksh/bash/sh 可用性（shell 工具依赖）
//   6. git                —— 插件安装（install.ts crossSpawn git clone）依赖
//   7. TTY/编码           —— fallback TUI 与 UTF-8 终端通路

import { createRequire } from "node:module"
import { execFileSync, spawnSync } from "node:child_process"
import { DatabaseSync } from "node:sqlite"

const require = createRequire(import.meta.url)
const results = []
const add = (name, ok, detail) => results.push({ name, ok, detail })

// 1. Node 版本
const [major, minor] = process.versions.node.split(".").map(Number)
const nodeOk = major > 22 || (major === 22 && minor >= 5)
add(
  "Node 版本 ≥22.5（node:sqlite 硬要求）",
  nodeOk,
  `当前 ${process.versions.node}${nodeOk ? "" : " —— 需升级 Node（DevEco CLT 内置 node 或自编译 OHOS musl node）"}`,
)

// 2. node:sqlite 实测
try {
  const db = new DatabaseSync(":memory:")
  db.exec("CREATE TABLE t(x TEXT); INSERT INTO t VALUES ('ok')")
  const row = db.prepare("SELECT x FROM t").get()
  db.close()
  add("node:sqlite 可用", row?.x === "ok", "内存建表+查询成功")
} catch (error) {
  add("node:sqlite 可用", false, error instanceof Error ? error.message : String(error))
}

// 3. 平台/架构/libc
const libc = (() => {
  if (process.platform !== "linux") return "-"
  try {
    const report = process.report?.getReport?.()
    if (report?.header?.glibcVersionRuntime) return "glibc"
    const ldd = spawnSync("ldd", ["--version"], { encoding: "utf8" })
    if (ldd.status === 0 && /musl/i.test(ldd.stdout ?? "")) return "musl"
    return "unknown"
  } catch {
    return "unknown"
  }
})()
add("平台信息", true, `${process.platform}-${process.arch} libc=${libc}（原生包名拼接依据）`)

// 4. 原生模块四件套（缺失 → 对应功能降级，主链路不受影响）
const optionalNative = [
  ["@opentui/core", `@opentui/core-${process.platform}-${process.arch}`, "TUI 完整渲染（缺失自动走 fallback 纯 JS 渲染）"],
  ["koffi", "koffi", "Win32 专属 FFI（非 Windows 平台本就不加载）"],
  ["node-pty", "@lydell/node-pty", "交互式终端会话（缺失时 PTY 功能关闭，shell 工具不受影响）"],
  ["parcel-watcher", `@parcel/watcher-${process.platform}-${process.arch}${process.platform === "linux" ? `-${libc === "musl" ? "musl" : "glibc"}` : ""}`, "文件监听（缺失时降级 chokidar 轮询）"],
]
for (const [label, pkg, impact] of optionalNative) {
  let ok = false
  // 平台包 exports 可能只声明 import 条件（如 @opentui/core-*），require 会误报，
  // 必须用动态 import 真实加载探测
  try {
    await import(pkg)
    ok = true
  } catch {}
  add(`原生模块 ${label}`, ok, ok ? `${pkg} 可加载` : `${pkg} 缺失 → ${impact}`)
}

// 5. 终端与 shell
const isTty = process.stdout.isTTY === true && process.stdin.isTTY === true
add("TTY 终端", isTty, isTty ? "交互式 CLI/TUI 可用" : "非 TTY 环境仅 headless 模式（gyc run）可用")
const term = process.env.TERM ?? "(未设置)"
add("TERM 环境变量", term !== "(未设置)" && term !== "dumb", term)
const shells = ["mksh", "bash", "sh", "zsh"]
const whichCmd = process.platform === "win32" ? "where" : "which"
const found = []
for (const sh of shells) {
  try {
    execFileSync(whichCmd, [sh], { encoding: "utf8" })
    found.push(sh)
  } catch {}
}
add("可用 shell", found.length > 0, found.length > 0 ? found.join(", ") + "（$SHELL=" + (process.env.SHELL ?? "未设置") + "）" : "未找到任何 shell —— shell 工具不可用")

// 6. git
let gitVer = undefined
try {
  gitVer = execFileSync("git", ["--version"], { encoding: "utf8" }).trim()
} catch {}
add("git 可用", gitVer !== undefined, gitVer ?? "缺失 → 插件 git 源安装不可用（tar 包安装不受影响）")

// 汇总
console.log("\n=== gyc-code 鸿蒙 PC 环境预检 ===\n")
for (const { name, ok, detail } of results) {
  console.log(`${ok ? "[通过]" : "[降级]"} ${name}`)
  console.log(`       ${detail}`)
}
const blocking = results.filter((r) => !r.ok && r.name.startsWith("Node") || (!r.ok && r.name.includes("node:sqlite")))
const degraded = results.filter((r) => !r.ok && !blocking.includes(r))
console.log("\n=== 结论 ===")
if (blocking.length > 0) {
  console.log(`存在 ${blocking.length} 项硬阻塞（存储层无法工作），需先解决 Node 运行时供给。`)
} else {
  console.log("核心链路（headless CLI + shell 工具 + SQLite 存储）可运行。")
}
if (degraded.length > 0) {
  console.log(`另有 ${degraded.length} 项能力降级（见上方 [降级] 项），不影响主链路。`)
}
console.log("")
