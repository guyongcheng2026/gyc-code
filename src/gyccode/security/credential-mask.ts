// P2-5 沙箱凭据 mask（对标 Claude Code sandbox credential mask）：
// 沙箱内命令读取凭据文件时只看到哨兵副本，真实值由出口代理替换。
// 本模块提供纯逻辑：把文本中的已知密钥值替换为 `[REDACTED:<len>]`，
// 并保留长度信息以便下游按需还原/审计。

export const REDACTED_PREFIX = "[REDACTED:"

/** 生成哨兵（带原值长度，便于诊断但不泄露内容）。 */
export function sentinel(secret: string): string {
  return `${REDACTED_PREFIX}${secret.length}]`
}

/**
 * 遮蔽文本中出现的所有密钥值。
 * 按长度降序替换，避免短密钥是长密钥子串时把长密钥切碎。
 */
export function maskSecrets(content: string, secrets: readonly string[]): string {
  const unique = Array.from(new Set(secrets.filter((s) => s.length >= 4)))
  unique.sort((a, b) => b.length - a.length)
  let out = content
  for (const secret of unique) {
    if (out.includes(secret)) out = out.split(secret).join(sentinel(secret))
  }
  return out
}

/** 判断文本中是否仍残留任何密钥（用于 mask 后的自检）。 */
export function containsSecret(content: string, secrets: readonly string[]): boolean {
  return secrets.some((s) => s.length >= 4 && content.includes(s))
}

/** 沙箱内凭据读取策略：mask（默认）/ allow（显式放开）/ deny。 */
export type CredentialReadPolicy = "mask" | "allow" | "deny"

export function applyCredentialPolicy(
  content: string,
  secrets: readonly string[],
  policy: CredentialReadPolicy,
): { ok: boolean; content: string } {
  if (policy === "deny") return { ok: false, content: "" }
  if (policy === "allow") return { ok: true, content }
  return { ok: true, content: maskSecrets(content, secrets) }
}
