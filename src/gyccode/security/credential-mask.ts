import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto"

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

// 7.3-P1：国密 SM4 加密，用于敏感信息存储与传输保护
const SM4_ALG = "sm4"
const SM4_KEY_LEN = 16
const SM4_IV_LEN = 16

function sm4KeyFromEnv(): Buffer {
  const raw = process.env.GYCCODE_SM4_KEY
  if (!raw) throw new Error("GYCCODE_SM4_KEY 未设置，SM4 加密不可用")
  const buf = Buffer.from(raw, "hex")
  if (buf.length !== SM4_KEY_LEN) throw new Error("GYCCODE_SM4_KEY 必须为 16 字节（32 位十六进制）")
  return buf
}

const SM4_MAC_LEN = 32

/** 加密完整性标签：对 iv + 密文做 HMAC-SHA256，防止密文被篡改或重放。 */
function sm4Tag(key: Buffer, iv: Buffer, encrypted: Buffer): Buffer {
  return createHmac("sha256", key).update(iv).update(encrypted).digest()
}

/** SM4-CBC 加密（encrypt-then-MAC），返回 Base64 编码的 iv + ciphertext + tag。 */
export function sm4Encrypt(plaintext: string): string {
  const key = sm4KeyFromEnv()
  const iv = randomBytes(SM4_IV_LEN)
  const cipher = createCipheriv(SM4_ALG, key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  const tag = sm4Tag(key, iv, encrypted)
  return Buffer.concat([iv, encrypted, tag]).toString("base64")
}

/** SM4-CBC 解密，接受 Base64 编码的 iv + ciphertext + tag；标签不匹配直接拒绝。 */
export function sm4Decrypt(ciphertextB64: string): string {
  const key = sm4KeyFromEnv()
  const data = Buffer.from(ciphertextB64, "base64")
  if (data.length < SM4_IV_LEN + SM4_MAC_LEN) throw new Error("SM4 密文格式非法：长度不足")
  const iv = data.subarray(0, SM4_IV_LEN)
  const encrypted = data.subarray(SM4_IV_LEN, data.length - SM4_MAC_LEN)
  const tag = data.subarray(data.length - SM4_MAC_LEN)
  const expected = sm4Tag(key, iv, encrypted)
  if (!timingSafeEqual(tag, expected)) throw new Error("SM4 密文完整性校验失败：可能被篡改")
  const decipher = createDecipheriv(SM4_ALG, key, iv)
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()])
  return decrypted.toString("utf8")
}
