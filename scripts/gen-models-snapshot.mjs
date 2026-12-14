/**
 * gen-models-snapshot.mjs — 生成内置模型快照（无网络兜底）
 *
 * 从 models-mirror/api.json 筛选主流供应商（国内+国际白名单），
 * 生成两个文件并打包进 CLI：
 * - src/core/models-dev-snapshot.json：快照数据本体（约 1MB，勿手改）
 * - src/core/models-dev-snapshot.ts：薄包装，动态 import 上面的 JSON
 *
 * 为什么拆成 JSON + 薄 TS：数据本体走 JSON 资源，构建器可直接按资源处理，
 * 避免把 1MB 数据塞进 TS 模块体（内联版本会让 tsc 解析与打包都更慢）。
 *
 * 作用：无网络/网络差时 models 仍有主流模型可用（fallback 链 disk → snapshot → fetch）；
 * 网络好时 fetch 镜像更新缓存，快照仅作兜底。
 *
 * 用法：bun scripts/sync-models.mjs && bun scripts/gen-models-snapshot.mjs
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { readFile } from "node:fs/promises"
import { WHITELIST } from "./shared-models-providers.mjs"

const ROOT = resolve(import.meta.dirname, "..")
const MIRROR = join(ROOT, "models-mirror", "api.json")
const OUT_JSON = join(ROOT, "src", "core", "models-dev-snapshot.json")
const OUT_TS = join(ROOT, "src", "core", "models-dev-snapshot.ts")

if (!existsSync(MIRROR)) {
  console.error(`[失败] 模型镜像不存在：${MIRROR}，请先运行 bun scripts/sync-models.mjs 生成`)
  process.exit(1)
}

const mirror = JSON.parse(await readFile(MIRROR, "utf8"))
const picked = Object.fromEntries(WHITELIST.filter((k) => mirror[k]).map((k) => [k, mirror[k]]))
const missing = WHITELIST.filter((k) => !mirror[k])
if (missing.length) console.warn(`[警告] 白名单未命中：${missing.join(", ")}`)

const providers = Object.keys(picked).length
const models = Object.values(picked).reduce((s, p) => s + Object.keys(p.models).length, 0)
const json = JSON.stringify(picked)

const ts = `/**
 * models-dev-snapshot.ts — 内置模型快照（自动生成，勿手改）
 *
 * 来源：scripts/gen-models-snapshot.mjs（由 models-mirror/api.json 筛选主流供应商生成）
 * 作用：无网络兜底（fallback 链 disk → snapshot → fetch），网络可用时 fetch 镜像更新
 * 规模：${providers} 供应商 / ${models} 模型
 */

import snapshot from "./models-dev-snapshot.json"

/** 内置模型快照（JSON 资源，见 scripts/gen-models-snapshot.mjs）。 */
export const MODELS_DEV_SNAPSHOT = snapshot as Record<string, unknown>
`

mkdirSync(dirname(OUT_JSON), { recursive: true })
writeFileSync(OUT_JSON, json, "utf8")
writeFileSync(OUT_TS, ts, "utf8")
console.log(`[完成] 内置快照已生成：${OUT_JSON}`)
console.log(`       ${OUT_TS}`)
console.log(`       供应商 ${providers} 个 / 模型 ${models} 个 / ${(json.length / 1024).toFixed(0)} KB`)
