import { randomBytes, createHash } from "node:crypto"
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const KMS_DIR = join(REPO, "security/kms-local")
const KEY_DIR = join(KMS_DIR, "rotated")
const ROTATION_INTERVAL_DAYS = 90

function generateDataKey() {
  return randomBytes(32).toString("base64")
}

function keyId() {
  return createHash("sha256").update(Date.now().toString() + randomBytes(16).toString("hex")).digest("hex").slice(0, 16)
}

function loadActiveKey() {
  const path = join(KMS_DIR, "active-key.json")
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, "utf8"))
}

function saveActiveKey(key) {
  mkdirSync(KMS_DIR, { recursive: true })
  writeFileSync(join(KMS_DIR, "active-key.json"), JSON.stringify(key, null, 2))
}

function archiveKey(key) {
  mkdirSync(KEY_DIR, { recursive: true })
  writeFileSync(join(KEY_DIR, key.keyId + ".json"), JSON.stringify(key, null, 2))
}

function main() {
  mkdirSync(KMS_DIR, { recursive: true })

  const active = loadActiveKey()
  const now = Date.now()
  const needsRotation = !active || now - new Date(active.createdAt).getTime() > ROTATION_INTERVAL_DAYS * 24 * 3600 * 1000

  let result
  if (needsRotation) {
    const newKey = {
      keyId: keyId(),
      key: generateDataKey(),
      createdAt: now,
      expiresAt: now + ROTATION_INTERVAL_DAYS * 24 * 3600 * 1000,
      revoked: false,
      algorithm: "aes-256-gcm"
    }
    if (active) {
      active.revoked = true
      archiveKey(active)
    }
    saveActiveKey(newKey)
    result = { rotated: true, newKeyId: newKey.keyId, previousRevoked: !!active }
  } else {
    result = { rotated: false, currentKeyId: active.keyId, daysRemaining: Math.ceil((active.expiresAt - now) / (24 * 3600 * 1000)) }
  }

  const reportPath = join(KMS_DIR, "rotation-report.json")
  writeFileSync(reportPath, JSON.stringify(result, null, 2))
  console.log("[ok] key-rotator: 轮换检查完成，" + (result.rotated ? "已轮换新密钥 " + result.newKeyId : "当前密钥有效，剩余 " + result.daysRemaining + " 天"))
  if (result.previousRevoked) console.log("[ok] kms-local: 旧密钥已吊销并归档")
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
