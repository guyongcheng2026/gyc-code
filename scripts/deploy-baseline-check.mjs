// 部署阶段配置基线检查（7.7-P2）
//
// 用法:
//   bun scripts/deploy-baseline-check.mjs              检查部署配置基线
//
// 检查项：
//   - GYCCODE_SERVER_PASSWORD 是否已设置（secure-by-default）
//   - GYCCODE_ENABLE_PROJECT_MCP 是否为 false（默认关闭项目级 MCP 自动加载）
//   - GYCCODE_ENABLE_PROJECT_HOOKS 是否为 false（默认关闭项目级 hooks 自动加载）
//   - GYCCODE_PURE 是否为 true（纯净模式，禁用不必要的扩展）
//   - GYCCODE_FOUR_SEPARATION 是否为 1（启用四岗分离）
//   - GYCCODE_USER_ROLE 是否已设置（用户角色明确）
//   - rate-limit 是否启用（未配置密码时也应启用基线限流）
//
// 检查不通过时退出码 1，阻断部署。
import { readFileSync, existsSync } from "fs"

function truthy(value) {
  return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase())
}

function main() {
  const failures = []
  const warnings = []

  if (!process.env.GYCCODE_SERVER_PASSWORD) {
    failures.push("GYCCODE_SERVER_PASSWORD 未设置（服务端鉴权密码，secure-by-default）")
  }
  // 这两个开关描述是「应设为 false/未设置」，旧实现却要求它们为真，逻辑相反
  for (const key of ["GYCCODE_ENABLE_PROJECT_MCP", "GYCCODE_ENABLE_PROJECT_HOOKS"]) {
    if (truthy(process.env[key])) {
      failures.push(`${key}=${process.env[key]}（项目级 MCP/hooks 自动加载存在 RCE 风险，应关闭）`)
    }
  }
  if (!truthy(process.env.GYCCODE_PURE)) {
    failures.push("GYCCODE_PURE 应设为 1（纯净模式，禁用不必要扩展）")
  }
  if (!truthy(process.env.GYCCODE_FOUR_SEPARATION)) {
    failures.push("GYCCODE_FOUR_SEPARATION 应设为 1（启用四岗分离）")
  }
  if (!process.env.GYCCODE_USER_ROLE) {
    failures.push("GYCCODE_USER_ROLE 未设置（四岗分离必填）")
  }

  // 检查 rate-limit 是否在代码中始终启用（已在 rate-limit.ts 修改）
  // 此处仅做提示
  warnings.push("确认 rate-limit.ts 已修改为始终启用基线限流")

  if (failures.length > 0) {
    console.error("[deploy-baseline-check] 部署配置基线检查不通过：")
    for (const m of failures) console.error(`  - ${m}`)
    console.error("\n请在部署前修正上述配置，确保 secure-by-default。")
    process.exit(1)
  }

  console.log("[deploy-baseline-check] 部署配置基线检查通过。")
  for (const w of warnings) console.log(`  [提示] ${w}`)
}

try {
  main()
} catch (err) {
  console.error("[deploy-baseline-check] 执行失败：", err?.message ?? err)
  process.exit(1)
}
