// P2-7 企业 SSO 接入（对标 Claude Code Workforce Identity / Entra ID）：
// 配置面 + 校验纯逻辑；实际登录跳转由各云厂商 CLI/SDK 负责，本模块只保证
// 配置在进入登录流程前是合法且可诊断的。

export type SsoProvider = "workforce-identity" | "entra-id" | "google"

export type SsoConfig = {
  provider: SsoProvider
  /** 组织租户/项目标识（Workforce Identity 用 project，Entra 用 tenantId） */
  tenantId?: string
  /** 允许的邮箱域（空 = 不限制） */
  allowedDomains?: readonly string[]
  /** 登录后是否自动套用组织设置 */
  applyOrgSettings?: boolean
}

export type SsoValidation = { ok: true } | { ok: false; errors: string[] }

const PROVIDERS: readonly SsoProvider[] = ["workforce-identity", "entra-id", "google"]
const TENANT_REQUIRED: readonly SsoProvider[] = ["workforce-identity", "entra-id"]
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i

/** 校验 SSO 配置；返回全部错误而非首个，便于一次修正。 */
export function validateSsoConfig(config: SsoConfig): SsoValidation {
  const errors: string[] = []
  if (!PROVIDERS.includes(config.provider)) {
    errors.push(`不支持的 SSO provider：${String(config.provider)}`)
  }
  if (TENANT_REQUIRED.includes(config.provider) && !config.tenantId?.trim()) {
    errors.push(`${config.provider} 需要配置 tenantId`)
  }
  for (const domain of config.allowedDomains ?? []) {
    if (!DOMAIN_RE.test(domain)) errors.push(`非法邮箱域：${domain}`)
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors }
}

/** 判断登录邮箱是否在允许域内（未配置域时放行）。 */
export function isEmailAllowed(config: SsoConfig, email: string): boolean {
  const domains = config.allowedDomains ?? []
  if (domains.length === 0) return true
  const at = email.lastIndexOf("@")
  if (at <= 0) return false
  const domain = email.slice(at + 1).toLowerCase()
  return domains.some((d) => d.toLowerCase() === domain)
}
