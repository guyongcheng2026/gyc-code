// 模型供应商安全评估（7.4-P1）
//
// 用法:
//   bun scripts/model-supply-check.mjs              评估配置的模型供应商安全性
//
// 对模型来源、版本进行背景调查，禁止使用来源不明的第三方模型。
// 评估结果用于决定是否允许在 gyccode 中使用该模型供应商。
import { readFileSync, existsSync } from "fs"
import { join } from "path"

// 信任的模型供应商白名单（基于安全评估结果；含产品模板随附的已评估供应商）
const TRUSTED_PROVIDERS = new Set([
  "openai",
  "anthropic",
  "google",
  "azure",
  "bedrock",
  "vertex",
  "deepseek",
  "openrouter",
  "zhipuai",
  "siliconflow",
  "sensenova",
  "opencode-zen",
])

/** 去 JSONC 注释/尾逗号（跳过字符串字面量，避免把 https:// 里的 // 当注释）。 */
function stripJsonc(text) {
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i++
      continue
    }
    out += ch
  }
  return out.replace(/,\s*([}\]])/g, "$1")
}

function loadProviderConfig() {
  const configPath = join(process.cwd(), "config.template.jsonc")
  if (!existsSync(configPath)) return []
  try {
    const cfg = JSON.parse(stripJsonc(readFileSync(configPath, "utf-8")))
    return Object.keys(cfg.provider || {})
  } catch (err) {
    console.error(`[model-supply-check] 配置解析失败：${err.message}`)
    process.exit(1)
  }
}

function assessProvider(provider) {
  const trusted = TRUSTED_PROVIDERS.has(provider.toLowerCase())
  return {
    provider,
    trusted,
    reason: trusted ? "供应商在信任白名单内" : "供应商不在信任白名单，禁止使用来源不明的第三方模型",
  }
}

function main() {
  const providers = loadProviderConfig()
  const results = providers.map(assessProvider)

  const untrusted = results.filter((r) => !r.trusted)

  console.log(`[model-supply-check] 评估 ${providers.length} 个模型供应商：`)
  for (const r of results) {
    console.log(`  ${r.trusted ? "✓" : "✗"} ${r.provider}: ${r.reason}`)
  }

  if (untrusted.length > 0) {
    console.error(`\n[model-supply-check] 发现 ${untrusted.length} 个不受信任的模型供应商，禁止使用。`)
    process.exit(1)
  }
  console.log("[model-supply-check] 所有模型供应商通过安全评估。")
}

try {
  main()
} catch (err) {
  console.error("[model-supply-check] 执行失败：", err?.message ?? err)
  process.exit(1)
}
