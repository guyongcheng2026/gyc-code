import { createHash, sign, verify, generateKeyPairSync, createPrivateKey, createPublicKey } from "node:crypto"
import * as os from "node:os"
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { execSync } from "node:child_process"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const DIST = join(REPO, "dist")
const PROVENANCE_DIR = join(DIST, "provenance")
const KEY_DIR = join(REPO, "security")
const KEY_PATH = join(KEY_DIR, "signing-key.pem")
const PUB_PATH = join(KEY_DIR, "signing-key.pub")

function gitSha() {
  try {
    return execSync("git rev-parse HEAD", { cwd: REPO, encoding: "utf8" }).trim()
  } catch {
    return "unknown"
  }
}

function lockfileHash() {
  try {
    const content = readFileSync(join(REPO, "bun.lock"), "utf8")
    return createHash("sha256").update(content).digest("hex")
  } catch {
    return "unknown"
  }
}

function ensureKeyPair() {
  if (!existsSync(KEY_PATH)) {
    mkdirSync(KEY_DIR, { recursive: true })
    const { privateKey, publicKey } = generateKeyPairSync("ed25519")
    writeFileSync(KEY_PATH, privateKey.export({ type: "pkcs8", format: "pem" }))
    writeFileSync(PUB_PATH, publicKey.export({ type: "spki", format: "pem" }))
  }
  return { privateKey: createPrivateKey(readFileSync(KEY_PATH, "utf8")), publicKey: createPublicKey(readFileSync(PUB_PATH, "utf8")) }
}

function main() {
  const { privateKey, publicKey } = ensureKeyPair()
  mkdirSync(PROVENANCE_DIR, { recursive: true })

  const buildId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const payload = {
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: "dist/", hash: { sha256: lockfileHash() } }],
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildId,
      timestamp: new Date().toISOString(),
      source: {
        type: "git",
        uri: "https://github.com/gyc-code/gyc-code",
        revision: gitSha()
      },
      builder: {
        id: process.env.GYCCODE_BUILDER_ID ?? getBuilderId(),
        version: process.version
      },
      materials: [
        {
          type: "lockfile",
          uri: "bun.lock",
          hash: { sha256: lockfileHash() }
        }
      ],
      environment: {
        platform: process.platform,
        arch: process.arch
      }
    }
  }

  const signature = sign(null, Buffer.from(JSON.stringify(payload)), privateKey)
  const provenance = {
    ...payload,
    signature: signature.toString("base64")
  }

  const outPath = join(PROVENANCE_DIR, `${buildId}.json`)
  writeFileSync(outPath, JSON.stringify(provenance, null, 2))
  console.log(`[ok] SLSA provenance written: ${outPath}`)

  // 验签自检
  const ok = verify(null, Buffer.from(JSON.stringify(payload)), publicKey, Buffer.from(signature, "base64"))
  if (!ok) throw new Error("provenance self-verification failed")
  console.log("[ok] provenance self-verification passed")
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}

function getBuilderId() {
  try {
    return os.userInfo().username
  } catch {
    return "unknown"
  }
}
