/**
 * sync-models.mjs — 同步模型目录到自建镜像
 *
 * 从上游公共模型清单（models.opencode.ai/api.json，中立数据）拉取，
 * 落盘到 models-mirror/api.json，供自托管镜像站点（与插件市场同站部署）。
 *
 * 用法：bun scripts/sync-models.mjs
 * 产物：models-mirror/api.json（Record<string, Provider>，客户端 models-dev 读取格式）
 *
 * 客户端使用镜像：GYCCODE_MODELS_URL=http://localhost:8790/models gyc ...
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { DENYLIST } from "./shared-models-providers.mjs"

const ROOT = resolve(import.meta.dirname, "..")
const OUT_DIR = join(ROOT, "models-mirror")
const OUT_FILE = join(OUT_DIR, "api.json")

const SOURCE = process.env.GYCCODE_MODELS_SOURCE ?? "https://models.opencode.ai/api.json"

try {
  const res = await fetch(SOURCE, {
    headers: { "user-agent": "gyc-code/models-mirror" },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) {
    console.error(`[失败] 拉取 ${SOURCE} 返回 ${res.status}`)
    process.exit(1)
  }

  const text = await res.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    console.error("[失败] 响应不是合法 JSON")
    process.exit(1)
  }

  let deniedCount = 0
  for (const key of DENYLIST) {
    if (Object.prototype.hasOwnProperty.call(parsed, key)) {
      delete parsed[key]
      deniedCount++
    }
  }
  if (deniedCount > 0) {
    console.warn(`[警告] 上游命中 DENYLIST 并被移除：${deniedCount} 个提供商`)
  }

  const providers = Object.keys(parsed)
  const models = Object.values(parsed).reduce((sum, p) => sum + Object.keys(p.models ?? {}).length, 0)

// 模型数漂移检测：对比本次解析的模型总数与现有镜像文件（如存在）
// 差异超过阈值时输出警告，避免上游清单异常变更静默生效
const DRIFT_THRESHOLD = 0.1
let existingModels = 0
let existingProviders = 0
let existingModelIds = []
try {
  const existingText = await import("node:fs/promises").then((m) => m.readFile(OUT_FILE, "utf8"))
  const existingParsed = JSON.parse(existingText)
  existingModels = Object.values(existingParsed).reduce((sum, p) => sum + Object.keys(p.models ?? {}).length, 0)
  existingProviders = Object.keys(existingParsed).length
  existingModelIds = Object.values(existingParsed).flatMap((p) => Object.keys(p.models ?? {}))
} catch {
  // 首次同步、文件不可读或内容损坏，跳过漂移检测
}
if (existingModels > 0) {
  const drift = Math.abs(models - existingModels) / existingModels
  if (drift > DRIFT_THRESHOLD) {
    console.warn(`[警告] 模型数漂移：现有 ${existingModels} 个 → 本次 ${models} 个（变化率 ${(drift * 100).toFixed(1)}%），超出阈值 ${(DRIFT_THRESHOLD * 100).toFixed(0)}%`)
  }
  // 比对模型 ID 集合差异：检测“替换而非增减”的情况
  const currentModelIds = Object.values(parsed).flatMap((p) => Object.keys(p.models ?? {}))
  const removed = existingModelIds.filter((id) => !currentModelIds.includes(id))
  const added = currentModelIds.filter((id) => !existingModelIds.includes(id))
  if (removed.length > 0 || added.length > 0) {
    console.warn(
      `[警告] 模型集合变动：移除 ${removed.length} 个、新增 ${added.length} 个` +
        (removed.length > 0 ? `（示例移除：${removed.slice(0, 3).join(", ")}）` : "") +
        (added.length > 0 ? `（示例新增：${added.slice(0, 3).join(", ")}）` : ""),
    )
  }
}

mkdirSync(OUT_DIR, { recursive: true })
// 原子写：8.2MB 直接 writeFileSync 时，Ctrl+C / 磁盘满会留下半截 api.json，
// 而客户端只挡空对象 —— 截在合法 JSON 边界时会被当成有效清单静默缺 provider。
// 先写同目录临时文件再 rename（与 models-dev.ts 的 fetchAndWrite 保持一致）。
const TMP_FILE = `${OUT_FILE}.${process.pid}.tmp`
try {
  writeFileSync(TMP_FILE, JSON.stringify(parsed, null, 2), "utf8")
  renameSync(TMP_FILE, OUT_FILE)
} catch (err) {
  rmSync(TMP_FILE, { force: true })
  console.error(`[失败] 写入模型镜像：${err}`)
  process.exit(1)
}
console.log(`[完成] 模型镜像已生成：${OUT_FILE}`)
console.log(`       供应商 ${providers.length} 个 / 模型 ${models} 个`)
console.log(`       部署：与插件市场同站托管，客户端设 GYCCODE_MODELS_URL=http://<host>/models 指向本目录`)
} catch (err) {
  console.error(`[失败] 同步模型镜像异常：${err}`)
  process.exit(1)
}
