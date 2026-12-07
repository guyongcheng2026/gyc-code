#!/usr/bin/env bun
// 离线 License Key 生成工具（首版）。
// 私钥与内容加密密钥仅留在本机，通过环境变量注入，不入仓库，不随安装包分发。
// 用法：
//   LICENSE_SIGN_PRIVATE_KEY_PEM="$(cat license_sign_private.pem)" \
//   LICENSE_CONTENT_KEY_HEX="<32字节hex>" \
//   bun scripts/gen-license.mjs --device-id <DEVICE_ID> --expires-at <UNIX_MS> --features <BITMASK>
// 输出：单行 License Key 字符串，通过邮件/即时通讯发送给用户。

import { sign, createCipheriv, randomBytes, randomUUID } from "node:crypto"

const PRIVATE_KEY_PEM = process.env.LICENSE_SIGN_PRIVATE_KEY_PEM
const CONTENT_KEY_HEX = process.env.LICENSE_CONTENT_KEY_HEX

if (!PRIVATE_KEY_PEM) {
  console.error("缺少环境变量 LICENSE_SIGN_PRIVATE_KEY_PEM")
  process.exit(1)
}
if (!CONTENT_KEY_HEX || CONTENT_KEY_HEX.length !== 64) {
  console.error("缺少或格式错误的环境变量 LICENSE_CONTENT_KEY_HEX（需 32 字节，64 个十六进制字符）")
  process.exit(1)
}

const args = process.argv.slice(2)
const opts = {}
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith("--") && i + 1 < args.length) {
    opts[args[i].slice(2)] = args[i + 1]
    i++
  }
}

const deviceId = opts["device-id"]
const expiresAt = Number(opts["expires-at"] || "0")
const features = Number(opts["features"] || "1")

if (!deviceId) {
  console.error("缺少参数 --device-id <DEVICE_ID>")
  process.exit(1)
}
if (!Number.isFinite(expiresAt) || expiresAt < 0) {
  console.error("--expires-at 必须为非负整数（Unix 毫秒，0 表示永久）")
  process.exit(1)
}
if (!Number.isFinite(features) || features < 0) {
  console.error("--features 必须为非负整数（功能权限位掩码）")
  process.exit(1)
}

// 1. 构造 License 载荷
const payload = {
  ver: 1,
  keyId: randomUUID(),
  deviceId,
  expiresAt,
  features,
  issuedAt: Date.now(),
}

// 2. AES-256-GCM 加密载荷
const contentKey = Buffer.from(CONTENT_KEY_HEX, "hex")
const iv = randomBytes(12)
const cipher = createCipheriv("aes-256-gcm", contentKey, iv)
const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()])
const authTag = cipher.getAuthTag()

// 3. Ed25519 签名：签署 iv || ciphertext || authTag
const signedData = Buffer.concat([iv, ciphertext, authTag])
const signature = sign(null, signedData, { key: PRIVATE_KEY_PEM, padding: undefined })

// 4. License Key = base64url(iv || ciphertext || authTag || signature)
const licenseKey = Buffer.concat([iv, ciphertext, authTag, signature]).toString("base64url")

console.log(`gyc-lic-v1:${licenseKey}`)
