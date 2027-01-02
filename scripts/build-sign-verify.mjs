import { sign, verify, generateKeyPairSync, createPrivateKey, createPublicKey } from "node:crypto"
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const DIST = join(REPO, "dist")
const SIG_DIR = join(DIST, "signatures")
const KEY_DIR = join(REPO, "security")
const KEY_PATH = join(KEY_DIR, "build-sign-key.pem")
const PUB_PATH = join(KEY_DIR, "build-sign-key.pub")

function ensureKeyPair() {
  if (!existsSync(KEY_PATH)) {
    mkdirSync(KEY_DIR, { recursive: true })
    const { privateKey, publicKey } = generateKeyPairSync("ed25519")
    writeFileSync(KEY_PATH, privateKey.export({ type: "pkcs8", format: "pem" }))
    writeFileSync(PUB_PATH, publicKey.export({ type: "spki", format: "pem" }))
  }
  return {
    privateKey: createPrivateKey(readFileSync(KEY_PATH, "utf8")),
    publicKey: createPublicKey(readFileSync(PUB_PATH, "utf8"))
  }
}

function hashFile(filePath) {
  const content = readFileSync(filePath)
  return createHash("sha256").update(content).digest("hex")
}

function collectDistFiles(dir) {
  const results = []
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectDistFiles(full))
    } else {
      results.push(full)
    }
  }
  return results
}

function main() {
  const { privateKey, publicKey } = ensureKeyPair()
  mkdirSync(SIG_DIR, { recursive: true })

  const files = collectDistFiles(DIST).filter((f) => !f.endsWith(".json") || f.includes("provenance"))
  const manifest = {}

  for (const file of files) {
    const rel = file.replace(DIST + "/", "")
    const digest = hashFile(file)
    manifest[rel] = digest
  }

  const signature = sign(null, Buffer.from(JSON.stringify(manifest, null, 2)), privateKey)
  const sigPath = join(SIG_DIR, "dist-manifest.sig")
  writeFileSync(sigPath, signature.toString("base64"))
  const manifestPath = join(SIG_DIR, "dist-manifest.json")
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))

  // 验签自检
  const ok = verify(null, Buffer.from(JSON.stringify(manifest, null, 2)), publicKey, Buffer.from(signature, "base64"))
  if (!ok) throw new Error("build-sign-verify self-verification failed")

  console.log("[ok] build-sign-verify: " + files.length + " 个文件已签名，输出：" + sigPath)
  console.log("[ok] build-sign-verify self-verification passed")
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
