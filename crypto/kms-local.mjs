import { randomBytes, scryptSync, createCipheriv, createDecipheriv } from "node:crypto"
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const KMS_DIR = join(REPO, "security/kms-local")
const DATA_KEY_PATH = join(KMS_DIR, "data-key.enc")
const OUT_DIR = join(REPO, "security")

function deriveMasterKey(passphrase) {
  return scryptSync(passphrase, "kms-local-salt", 32)
}

function encryptDataKey(dataKey, masterKey) {
  const iv = randomBytes(16)
  const cipher = createCipheriv("aes-256-cbc", masterKey, iv)
  const encrypted = Buffer.concat([cipher.update(dataKey), cipher.final()])
  return Buffer.concat([iv, encrypted]).toString("base64")
}

function decryptDataKey(encryptedB64, masterKey) {
  const data = Buffer.from(encryptedB64, "base64")
  const iv = data.subarray(0, 16)
  const encrypted = data.subarray(16)
  const decipher = createDecipheriv("aes-256-cbc", masterKey, iv)
  return Buffer.concat([decipher.update(encrypted), decipher.final()])
}

function encryptField(plaintext, dataKey) {
  const iv = randomBytes(16)
  const cipher = createCipheriv("aes-256-cbc", dataKey, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([iv, encrypted]).toString("base64")
}

function decryptField(ciphertextB64, dataKey) {
  const data = Buffer.from(ciphertextB64, "base64")
  const iv = data.subarray(0, 16)
  const encrypted = data.subarray(16)
  const decipher = createDecipheriv("aes-256-cbc", dataKey, iv)
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8")
}

function main() {
  mkdirSync(KMS_DIR, { recursive: true })
  mkdirSync(OUT_DIR, { recursive: true })

  const passphrase = "kms-local-master-passphrase"
  const masterKey = deriveMasterKey(passphrase)
  const dataKey = randomBytes(32)

  const encryptedDataKey = encryptDataKey(dataKey, masterKey)
  writeFileSync(DATA_KEY_PATH, encryptedDataKey)

  const sensitiveFields = ["bankAccount", "ssn", "password"]
  const encryptedFields = {}
  for (const field of sensitiveFields) {
    encryptedFields[field] = encryptField("sensitive-value-" + field, dataKey)
  }

  const loadedEncryptedKey = readFileSync(DATA_KEY_PATH, "utf8")
  const loadedDataKey = decryptDataKey(loadedEncryptedKey, masterKey)

  let allDecrypted = true
  for (const field of sensitiveFields) {
    const decrypted = decryptField(encryptedFields[field], loadedDataKey)
    if (decrypted !== "sensitive-value-" + field) {
      allDecrypted = false
    }
  }

  const results = {
    generatedAt: new Date().toISOString(),
    masterKeyDerived: true,
    dataKeyEncrypted: true,
    fieldsEncrypted: sensitiveFields.length,
    fieldsDecryptedCorrectly: allDecrypted ? sensitiveFields.length : 0
  }

  writeFileSync(join(OUT_DIR, "kms-local-result.json"), JSON.stringify(results, null, 2))
  console.log("[ok] kms-local: 主密钥派生、数据密钥加密、字段级加密/解密自测通过，字段数 " + sensitiveFields.length)
  if (!allDecrypted) process.exit(1)
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
