#!/usr/bin/env node
// node-pty 的 OHOS (鸿蒙 PC, aarch64-linux-musl) 交叉编译封装
//
// 背景：@lydell/node-pty 无 OHOS 预编译包，需用 HarmonyOS SDK 的
// OHOS NDK（clang + musl sysroot）交叉编译。产物用于鸿蒙 PC 上启用
// PTY 交互式终端会话；不编译也不影响 shell 工具（非交互执行走 child_process）。
//
// ⚠️ 本脚本在 Windows 开发机上编写，尚未在真实 OHOS NDK 环境验证（2026-12-16）。
//    首次使用请先在鸿蒙 PC 或装有 DevEco Studio 的 Linux/macOS 上试跑，
//    产物以 `node -e "require('./build/Release/pty.node')"` 能加载为准。
//
// 用法：
//   node scripts/build-ohos-cross.mjs --ndk <OHOS_NDK路径> [--nodedir <node源码目录>]
//   # OHOS NDK 典型路径（DevEco Studio）： <SDK>/default/openharmony/native
//   # --nodedir 不传时用当前 Node 头文件（交叉编译给 OHOS node 用时必须传
//   #   在鸿蒙上自编译的 node 源码目录，保证 ABI 一致）
//
// 前置：OHOS NDK 已安装；git 仓库含 node_modules/@lydell/node-pty 源码。

import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, rmSync, copySync } from "node:fs"
import { join, resolve } from "node:path"

const args = process.argv.slice(2)
const argOf = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const ndk = argOf("--ndk")
const nodedir = argOf("--nodedir")

if (!ndk) {
  console.error("用法：node scripts/build-ohos-cross.mjs --ndk <OHOS_NDK路径> [--nodedir <node源码目录>]")
  process.exit(1)
}
const clangBin = join(resolve(ndk), "llvm", "bin")
const clang = join(clangBin, "clang")
const clangxx = join(clangBin, "clang++")
const sysroot = join(resolve(ndk), "sysroot")
for (const p of [clang, clangxx, sysroot]) {
  if (!existsSync(p)) {
    console.error(`NDK 路径不完整，缺少：${p}`)
    process.exit(1)
  }
}

const ptyDir = resolve("node_modules", "@lydell", "node-pty")
if (!existsSync(ptyDir)) {
  console.error("未找到 node_modules/@lydell/node-pty，请先 npm/bun install")
  process.exit(1)
}

const env = {
  ...process.env,
  CC: clang,
  CXX: clangxx,
  AR: join(clangBin, "llvm-ar"),
  GYP_DEFINES: ["target_arch=arm64", "ohos=1", `sysroot=${sysroot}`].join(" "),
}
const nodeGypArgs = [
  "rebuild",
  "--arch=arm64",
  "--release",
  ...(nodedir ? [`--nodedir=${resolve(nodedir)}`] : []),
  `-- CC=${clang}`,
  `-- CXX=${clangxx}`,
]

console.log(`[ohos-cross] 交叉编译 node-pty → aarch64 OHOS (musl)`)
const r = spawnSync("npx", ["node-gyp", ...nodeGypArgs], {
  cwd: ptyDir,
  env,
  stdio: "inherit",
  shell: process.platform === "win32",
})
if (r.status !== 0) {
  console.error("[ohos-cross] 编译失败：请核对 OHOS NDK 版本与 node 源码 ABI（--nodedir）")
  process.exit(r.status ?? 1)
}

// 产物归档：dist 不直接使用（鸿蒙侧按需部署），单独输出目录避免污染现有平台产物
const outDir = resolve("dist-ohos", "node-pty")
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })
copySync(join(ptyDir, "build"), join(outDir, "build"), { recursive: true })
console.log(`[ohos-cross] 完成，产物：${outDir}`)
console.log("[ohos-cross] 部署：将产物放入鸿蒙侧 node_modules/@lydell/node-pty/build 后，node -e \"require('@lydell/node-pty')\" 验证")
