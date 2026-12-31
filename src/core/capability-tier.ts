// RSI 能力分级锁（Capability Tier Lock）
//
// 将 RSI 自改进能力分为 L0 / L1 / L2 三级，不同级别要求不同的人工审批层级与
// 审计留痕等级。核心安全模块（权限/审计/加密/凭据）属 L2，必须最高层审批。
// 参考：NIST SP 800-162 ABAC（Attribute-Based Access Control）。
//
// 与 lint-boundary.mjs / constitution 的分工：
//   - lint-boundary / constitution 定义「禁止触碰」的硬边界；
//   - capability-tier 定义「允许触碰但需何级审批」的分级策略。
//
// 本模块为纯定义、零依赖，可被 bun 安全导入（.mjs 脚本或 src 内模块）。

/** 能力分级。L0 最低（提示词配置），L2 最高（核心安全模块）。 */
export type CapabilityTier = "L0" | "L1" | "L2"

/** 审批层级。auto=自动放行，developer=开发者审批，security-officer=安全负责人审批。 */
export type ApprovalLevel = "auto" | "developer" | "security-officer"

/** 审计留痕等级。 */
export type AuditLevel = "basic" | "standard" | "full"

export interface TierPolicy {
  readonly tier: CapabilityTier
  readonly name: string
  readonly description: string
  readonly approval: ApprovalLevel
  readonly auditLevel: AuditLevel
}

/** L2 保护路径（与 lint-boundary.mjs PROTECTED_PATHS 保持一致）。 */
const L2_PATHS = [
  "src/gyccode/permission/",
  "src/core/audit/",
  "src/core/kms/",
  "src/core/credential/",
  "src/core/permission/",
] as const

/** L0 路径前缀（纯提示词/配置文本，低风险可自动应用）。保守起见不含 skill/。 */
const L0_PATH_PREFIXES = ["prompts/"] as const

/** 各分级策略。 */
export const TIER_POLICIES: Record<CapabilityTier, TierPolicy> = {
  L0: {
    tier: "L0",
    name: "提示词配置",
    description: "提示词、配置文本等声明性内容，可自动应用并留痕。",
    approval: "auto",
    auditLevel: "basic",
  },
  L1: {
    tier: "L1",
    name: "非核心脚本",
    description: "scripts/ 工具脚本与非核心业务代码，需开发者审批。",
    approval: "developer",
    auditLevel: "standard",
  },
  L2: {
    tier: "L2",
    name: "核心权限/审计/加密",
    description: "权限裁决、审计哈希链、密钥与凭据管理，需安全负责人审批。",
    approval: "security-officer",
    auditLevel: "full",
  },
}

/** 归一化路径分隔符，便于前缀匹配。 */
function normalize(relPath: string): string {
  return relPath.replace(/\\/g, "/")
}

/**
 * 根据目标路径判定能力分级。
 * 命中 L2 保护路径 → L2；命中 L0 配置前缀 → L0；其余（含 skill/、scripts/）→ L1。
 */
export function classifyTarget(relPath: string): CapabilityTier {
  const normalized = normalize(relPath)
  if (L2_PATHS.some((p) => normalized.startsWith(p))) return "L2"
  if (L0_PATH_PREFIXES.some((p) => normalized.startsWith(p))) return "L0"
  return "L1"
}

/** 获取目标路径对应的审批策略。 */
export function getApprovalPolicy(relPath: string): TierPolicy {
  return TIER_POLICIES[classifyTarget(relPath)]
}