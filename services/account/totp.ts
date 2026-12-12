// TOTP（RFC 6238，SHA-1，30 秒步长，6 位）——等保 8.1.4.1 a 第二因子。
// 纯 Node crypto 实现，无第三方依赖；用于账号服务登录的双因素校验。
import { createHmac, timingSafeEqual } from "node:crypto"

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

/** Base32 解码（忽略分隔符与非法字符）。 */
export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, "")
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch)
    if (idx < 0) continue
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

/** HOTP：HMAC-SHA1 动态截断。 */
export function hotp(secret: Buffer, counter: number, digits = 6): string {
  const buf = Buffer.alloc(8)
  buf.writeUInt32BE(Math.floor(counter / 0x1_0000_0000), 0)
  buf.writeUInt32BE(counter >>> 0, 4)
  const mac = createHmac("sha1", secret).update(buf).digest()
  const offset = mac[mac.length - 1]! & 0x0f
  const code =
    ((mac[offset]! & 0x7f) << 24) |
    ((mac[offset + 1]! & 0xff) << 16) |
    ((mac[offset + 2]! & 0xff) << 8) |
    (mac[offset + 3]! & 0xff)
  return String(code % 10 ** digits).padStart(digits, "0")
}

/** 校验 TOTP：允许 ±1 步（±30s）时钟漂移；常量时间比较防时序侧信道。 */
export function verifyTotp(base32Secret: string, code: string, now = Date.now()): boolean {
  const normalized = code.replace(/\s+/g, "")
  if (!/^\d{6}$/.test(normalized)) return false
  const secret = base32Decode(base32Secret)
  if (secret.length === 0) return false
  const counter = Math.floor(now / 30_000)
  for (const offset of [-1, 0, 1]) {
    const expected = hotp(secret, counter + offset)
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(normalized))) return true
  }
  return false
}

/** 生成随机 Base32 密钥（供绑定流程下发）。 */
export function generateTotpSecret(bytes = 20): string {
  const raw = Buffer.from(Array.from({ length: bytes }, () => Math.floor(Math.random() * 256)))
  let out = ""
  let bits = 0
  let value = 0
  for (const byte of raw) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}
