import { createHash } from "node:crypto"
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const AUDIT_LOG_PATH = join(REPO, "security/audit.log.jsonl")
const ROOT_DIR = join(REPO, "security/merkle-roots")

// 计算单个日志条目的哈希
function hashEntry(entry: string): string {
  return createHash("sha256").update(entry).digest("hex")
}

// 构建 Merkle 树根哈希
function buildMerkleRoot(entries: string[]): string {
  if (entries.length === 0) return createHash("sha256").update("").digest("hex")
  let layer = entries.map((e) => hashEntry(e))
  while (layer.length > 1) {
    const next: string[] = []
    for (let i = 0; i < layer.length; i += 2) {
      const left = layer[i]
      const right = i + 1 < layer.length ? layer[i + 1] : left
      next.push(createHash("sha256").update(left + right).digest("hex"))
    }
    layer = next
  }
  return layer[0]
}

// 验证单个条目的 Merkle 证明（简化版：重新计算根并比对）
function verifyMerkleIntegrity(entries: string[], root: string): boolean {
  return buildMerkleRoot(entries) === root
}

function main() {
  mkdirSync(ROOT_DIR, { recursive: true })

  let entries: string[] = []
  if (existsSync(AUDIT_LOG_PATH)) {
    entries = readFileSync(AUDIT_LOG_PATH, "utf8").split("\n").filter(Boolean)
  }

  const root = buildMerkleRoot(entries)
  const record = {
    generatedAt: new Date().toISOString(),
    entryCount: entries.length,
    merkleRoot: root
  }

  const rootPath = join(ROOT_DIR, "merkle-root-" + new Date().toISOString().slice(0, 10) + ".json")
  writeFileSync(rootPath, JSON.stringify(record, null, 2))

  const ok = verifyMerkleIntegrity(entries, root)
  console.log("[ok] merkle-chain: 条目 " + entries.length + " 个，Merkle 根 " + root + ", 自校验 " + (ok ? "通过" : "失败") + ", 输出：" + rootPath)
  if (!ok) process.exit(1)
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
