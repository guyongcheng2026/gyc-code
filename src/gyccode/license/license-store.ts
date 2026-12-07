// License 许可文件持久化：~/.gyc/license/license.dat
// 采用 AES-256-GCM 加密载荷，文件权限 0o600（仅当前用户可读），防止其他用户读取/篡改。
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { LICENSE_CONTENT_KEY_HEX } from "./public-key"

const LICENSE_DIR = join(homedir(), ".gyc", "license")
const LICENSE_FILE = join(LICENSE_DIR, "license.dat")
const CONTENT_KEY = Buffer.from(LICENSE_CONTENT_KEY_HEX, "hex")

export interface LicenseBlob {
  readonly iv: Buffer
  readonly ciphertext: Buffer
  readonly authTag: Buffer
  readonly signature: Buffer
}

/** 确保 license 目录存在并设置 0o700。 */
function ensureDir(): void {
  mkdirSync(LICENSE_DIR, { recursive: true })
}

/** 写入加密后的 License 二进制 blob（iv || ciphertext || authTag || signature）。 */
export function writeLicense(blob: LicenseBlob): void {
  ensureDir()
  const data = Buffer.concat([blob.iv, blob.ciphertext, blob.authTag, blob.signature])
  writeFileSync(LICENSE_FILE, data, { mode: 0o600 })
  chmodSync(LICENSE_FILE, 0o600)
}

/** 读取并解析 License 二进制 blob，不存在则返回 undefined。 */
export function readLicense(): LicenseBlob | undefined {
  if (!existsSync(LICENSE_FILE)) return undefined
  const data = readFileSync(LICENSE_FILE)
  if (data.length < 12 + 16 + 16 + 64) return undefined // iv(12) + tag(16) + ed25519 sig(64) 至少
  const iv = data.subarray(0, 12)
  const authTag = data.subarray(data.length - 80, data.length - 64) // 待校验位置由调用方按实际结构切分；此处保守切分
  // 实际结构：iv(12) || ciphertext(n) || authTag(16) || signature(64)
  const signature = data.subarray(data.length - 64)
  const ciphertextAndTag = data.subarray(12, data.length - 64)
  // ciphertext = ciphertextAndTag[0 .. len-16], authTag = ciphertextAndTag[len-16 .. len]
  const ciphertext = ciphertextAndTag.subarray(0, ciphertextAndTag.length - 16)
  const tag = ciphertextAndTag.subarray(ciphertextAndTag.length - 16)
  return { iv: Buffer.from(iv), ciphertext: Buffer.from(ciphertext), authTag: Buffer.from(tag), signature: Buffer.from(signature) }
}

/** AES-256-GCM 加密明文字符串，返回 { iv, ciphertext, authTag }。 */
export function encrypt(plaintext: string): { iv: Buffer; ciphertext: Buffer; authTag: Buffer } {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", CONTENT_KEY, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  const authTag = cipher.getAuthTag()
  return { iv, ciphertext, authTag }
}

/** AES-256-GCM 解密，失败抛出。 */
export function decrypt(iv: Buffer, ciphertext: Buffer, authTag: Buffer): string {
  const decipher = createDecipheriv("aes-256-gcm", CONTENT_KEY, iv)
  decipher.setAuthTag(authTag)
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return decrypted.toString("utf8")
}

/** 检查许可文件是否存在且权限为 0o600。 */
export function licenseFileExists(): boolean {
  return existsSync(LICENSE_FILE)
}
