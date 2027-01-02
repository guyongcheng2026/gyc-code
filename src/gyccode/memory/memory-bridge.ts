// Memory bridge — gyc-cli 跨会话记忆文件读写（双向同步）
// Based on @yunguang/memory UnifiedMemoryManager

import { mkdir, readFile, rename, rm, stat, writeFile } from "fs/promises"
import path from "path"
import { logWarn } from "@core/observability/log-error"
import { protectSecret, unprotectSecret } from "@core/util/dpapi"
import { createFileLock } from "./file-lock"
import { gycMemoryHome } from "./home"

// 缓存一致性：读操作可并发；写入（invalidateMemoryCache）递增代际计数，
// 使在飞行中的读不再回写快照，避免"写后读到写前内容"（见 readMemoriesCached）。
// P1 修复：跨会话记忆按项目隔离
// 基于 process.cwd() 生成项目隔离路径，避免不同项目记忆相互污染
export function getMemoryDir(agentID?: string): string {
  const memDir = path.join(gycMemoryHome(), "memory")
  const projectKey = getProjectKey()
  // 无 agentID 时保持原有项目级目录（memory/<projectKey>），向后兼容现有记忆文件；
  // 传入 agentID 时再向下一级（memory/<projectKey>/<agentID>），实现按代理范围隔离（T5/T7）。
  if (agentID === undefined || agentID === "default") {
    return path.join(memDir, projectKey)
  }
  return path.join(memDir, projectKey, agentID)
}

export function getProjectKey(): string {
  const cwd = process.cwd()
  const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean)
  const name = parts[parts.length - 1] || "default"
  return name.replace(/[^a-zA-Z0-9_-]/g, "_")
}

// Lazy getters to avoid module-level dependency on process.cwd()
// which can change during tests or multi-project scenarios.
const getMemDir = (agentID?: string) => getMemoryDir(agentID)
const getLegacyDir = () => path.join(gycMemoryHome(), "memory")

const getMemoryPath = (agentID?: string) => path.join(getMemDir(agentID), "gyccode_memory.md")

// 兼容旧文件名：读取时新文件缺失则回退旧文件，写入始终写新名
const getLegacyMemoryPath = () => path.join(getLegacyDir(), "hermes_gyccode_memory.md")
// 项目隔离前 gyc 写的是 memory/gyccode_memory.md，须继续兼容读取
const getPreProjectMemoryPath = () => path.join(getLegacyDir(), "gyccode_memory.md")

export interface MemoryEntry {
  key: string
  value: string
  tags?: string[]
}

const SEP = "\n§\n"
const KEY_PREFIX = "#memory_"

function isMissingError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const code = (error as { code?: unknown }).code
  return code === "ENOENT" || code === "ENOTDIR"
}

const optionalStat = async (file: string): Promise<{ mtimeMs: number; size: number } | null> => {
  try {
    const item = await stat(file)
    return { mtimeMs: Number(item.mtimeMs), size: Number(item.size) }
  } catch (error) {
    if (isMissingError(error)) return null
    throw error
  }
}

/** Read memory entries from the memory file */
export async function readMemories(agentID?: string): Promise<MemoryEntry[]> {
  try {
    if (agentID !== undefined && agentID !== "default") {
      // 指定代理时只读该代理的隔离目录，不回退到项目级旧文件，保证隔离。
      const content = decodeMemory(await readFile(getMemoryPath(agentID), "utf-8"))
      const blocks = content.split(SEP).filter(Boolean)
      return blocks.map((block, i) => ({
        key: block.trim().split("\n")[0]?.trim().match(/^#memory_(.+)$/i)?.[1] ?? String(i),
        value: block.trim(),
        tags: stripKeyHeader(block).match(/#\w+/g) || [],
      }))
    }
    const [projectStat, legacyStat, preProjectStat] = await Promise.all([
      optionalStat(getMemoryPath()),
      optionalStat(getLegacyMemoryPath()),
      optionalStat(getPreProjectMemoryPath()),
    ])
    if (!projectStat && !legacyStat && !preProjectStat) return []
    const content = decodeMemory(
      await readFile(getMemoryPath(), "utf-8")
        .catch(() => readFile(getLegacyMemoryPath(), "utf-8"))
        .catch(() => readFile(getPreProjectMemoryPath(), "utf-8")),
    )
    const blocks = content.split(SEP).filter(Boolean)
    return blocks.map((block, i) => ({
      key: block.trim().split("\n")[0]?.trim().match(/^#memory_(.+)$/i)?.[1] ?? String(i),
      value: block.trim(),
      tags: stripKeyHeader(block).match(/#\w+/g) || [],
    }))
  } catch (error) {
    logWarn("memory.bridge", `readMemories failed: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

/** Maximum number of memory entries to retain (FIFO eviction of oldest). */
export const MEMORY_MAX_ENTRIES = 200

/** Normalize a memory value for dedup comparison (lowercase, collapse whitespace). */
function normalizeForDedupe(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim()
}

/** Strip the "#memory_<key>" header line, returning only the content. */
export function stripKeyHeader(block: string): string {
  const lines = block.split("\n")
  const header = lines[0]
  if (header !== undefined && lines.length > 1 && /^#memory_/i.test(header.trim())) {
    return lines.slice(1).join("\n").trim()
  }
  return block.trim()
}

/** Atomic write: write to temp file then rename to avoid partial/corrupt writes. */
async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  // pid + random suffix: a bare timestamp collides when two processes write in
  // the same millisecond, and then one rename clobbers the other's temp file.
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  await writeFile(tmpPath, content, "utf-8")
  try {
    // Windows can fail the rename with EPERM/EBUSY while another handle is
    // still open, so retry briefly before giving up.
    let lastError: unknown
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await rename(tmpPath, filePath)
        return
      } catch (error) {
        lastError = error
        if (!isMissingError(error)) {
          await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
          continue
        }
        break
      }
    }
    throw lastError
  } catch (error) {
    // Don't leave a half-written .tmp orphan behind if the rename fails.
    // 临时文件可能已被清理，删除失败不阻断
    await rm(tmpPath, { force: true }).catch(() => {
      // rename 原始错误紧邻重抛，临时文件残留不掩盖真因
    })
    throw error
  }
}

/** Write a single entry to the memory file with dedup and cap enforcement. */
// 等保 8.1.4.8：记忆文件默认经 DPAPI/AES 保护后落盘（审查修复 P1-6）。
// 显式 GYC_MEMORY_ENCRYPT=0 才落明文（兼容排障/迁移场景）。
// 读取侧对无前缀明文自动兼容（解密失败回退原值），保证历史文件可读。
const memoryEncryptEnabled = () => process.env.GYC_MEMORY_ENCRYPT !== "0"

function decodeMemory(raw: string): string {
  if (!memoryEncryptEnabled() || raw === "") return raw
  try {
    return unprotectSecret(raw)
  } catch {
    return raw
  }
}

function encodeMemory(plain: string): string {
  return memoryEncryptEnabled() ? protectSecret(plain) : plain
}

export async function writeMemoryFile(
  entry: MemoryEntry,
  append = true,
  agentID?: string,
): Promise<void> {
  const fileLock = createFileLock(getMemoryPath(agentID))

  await fileLock.withLock(async () => {
    // P1 修复：每次写入前确保目录存在
    await mkdir(getMemDir(agentID), { recursive: true }).catch(() => {
      // 目录已存在时 mkdir 报 EEXIST 属正常；真失败会由下方读写暴露
    })

    const existing = decodeMemory(
      agentID !== undefined && agentID !== "default"
        ? await readFile(getMemoryPath(agentID), "utf-8").catch(() => "")
        : await readFile(getMemoryPath(), "utf-8")
            .catch(() => readFile(getLegacyMemoryPath(), "utf-8"))
            .catch(() => readFile(getPreProjectMemoryPath(), "utf-8"))
            .catch(() => ""),
    )

    if (!append) {
      await atomicWriteFile(getMemoryPath(agentID), encodeMemory(`${KEY_PREFIX}${entry.key}\n${entry.value}${SEP}`))
      invalidateMemoryCache()
      return
    }

    // Dedup: skip if normalized content already exists in the file.
    const normalizedNew = normalizeForDedupe(entry.value)
    const existingBlocks = existing.split(SEP).filter(Boolean)
    const isDuplicate = existingBlocks.some(
      (block) => normalizeForDedupe(stripKeyHeader(block)) === normalizedNew,
    )
    if (isDuplicate) return

    // Key upsert: 同 key 已存在则替换旧块而非追加。PSM 按 signature 更新
    // （pending→verified、hitCount 累加）依赖这一语义；普通记忆 key 唯一，不触发。
    const keyHeader = `${KEY_PREFIX}${entry.key}`
    let blocks = existingBlocks.filter((block) => block.trim().split("\n")[0]?.trim() !== keyHeader)

    // Cap enforcement: FIFO-evict oldest entries when at capacity.
    if (blocks.length >= MEMORY_MAX_ENTRIES) {
      blocks = blocks.slice(blocks.length - MEMORY_MAX_ENTRIES + 1)
    }

    const newBlock = `${KEY_PREFIX}${entry.key}\n${entry.value}`
    const content = [...blocks, newBlock].join(SEP) + SEP
    await atomicWriteFile(getMemoryPath(agentID), encodeMemory(content))
    invalidateMemoryCache()
  })
}

/** Compact memories: dedup existing entries and enforce the cap. */
export async function syncMemories(agentID?: string): Promise<MemoryEntry[]> {
  const fileLock = createFileLock(getMemoryPath(agentID))

  return await fileLock.withLock(async () => {
    // P1 修复：每次写入前确保目录存在
    await mkdir(getMemDir(agentID), { recursive: true }).catch(() => {
      // 目录已存在时 mkdir 报 EEXIST 属正常；真失败会由下方读写暴露
    })
    const entries = await readMemories(agentID)
    if (entries.length === 0) return entries

    // Dedup by normalized content, keeping the first occurrence.
    const seen = new Set<string>()
    const unique: MemoryEntry[] = []
    for (const entry of entries) {
      const normalized = normalizeForDedupe(stripKeyHeader(entry.value))
      if (seen.has(normalized)) continue
      seen.add(normalized)
      unique.push(entry)
    }

    // Enforce cap: keep the most recent entries.
    const capped = unique.length > MEMORY_MAX_ENTRIES ? unique.slice(unique.length - MEMORY_MAX_ENTRIES) : unique

    // readMemories returns value = full block (header line included),
    // so write the values back as-is without prepending another header.
    const content = capped.map((e) => e.value).join(SEP) + SEP
    await atomicWriteFile(getMemoryPath(agentID), content)
    invalidateMemoryCache()
    return capped
  })
}

/** Evict oldest entries until count <= max. */
export async function enforceMemoryCap(maxEntries?: number, agentID?: string): Promise<void> {
  const cap = maxEntries ?? MEMORY_MAX_ENTRIES
  const fileLock = createFileLock(getMemoryPath(agentID))
  await fileLock.withLock(async () => {
    await mkdir(getMemDir(agentID), { recursive: true }).catch(() => {
      // 目录已存在时 mkdir 报 EEXIST 属正常；真失败会由下方读写暴露
    })
    const entries = await readMemories(agentID)
    if (entries.length <= cap) return
    const keep = entries.slice(entries.length - cap)
    const content = keep.map((e) => e.value).join(SEP) + SEP
    await atomicWriteFile(getMemoryPath(agentID), content)
    invalidateMemoryCache()
  })
}

let memoryCache: MemoryEntry[] | null = null
let cacheGeneration = 0

/** Invalidate the memory cache so next read re-reads from disk. */
export function invalidateMemoryCache(): void {
  memoryCache = null
  cacheGeneration++
}

/** Read memories with in-process cache (per generation). */
export async function readMemoriesCached(): Promise<MemoryEntry[]> {
  const gen = cacheGeneration
  if (memoryCache !== null && gen === cacheGeneration) return memoryCache
  const entries = await readMemories()
  if (gen === cacheGeneration) memoryCache = entries
  return entries
}

/** Get memory file info (path + mtime + size) for the newest existing file。agentID 指定时只统计该代理文件。 */
export async function getMemoryFileInfo(agentID?: string): Promise<{ path: string; mtimeMs: number; size: number } | null> {
  if (agentID !== undefined && agentID !== "default") {
    const stat = await optionalStat(getMemoryPath(agentID))
    return stat ? { path: getMemoryPath(agentID), ...stat } : null
  }
  const [projectStat, legacyStat, preProjectStat] = await Promise.all([
    optionalStat(getMemoryPath()),
    optionalStat(getLegacyMemoryPath()),
    optionalStat(getPreProjectMemoryPath()),
  ])

  return (
    (projectStat ? { path: getMemoryPath(), ...projectStat } : undefined) ??
    (legacyStat ? { path: getLegacyMemoryPath(), ...legacyStat } : undefined) ??
    (preProjectStat ? { path: getPreProjectMemoryPath(), ...preProjectStat } : undefined) ??
    null
  )
}

/** Get the memory file path to write to。agentID 指定时返回该代理的路径。 */
export async function getMemoryFilePath(agentID?: string): Promise<string> {
  const info = await getMemoryFileInfo(agentID)
  return info?.path ?? getMemoryPath(agentID)
}

// Cache invalidation helpers for tests and external callers
export function clearMemoryCache(): void {
  memoryCache = null
  cacheGeneration++
}

/** Format memory entries for prompt injection with token budget. */
export function formatMemoriesForPrompt(
  entries: MemoryEntry[],
  budget: number = MEMORY_INJECTION_BUDGET,
  fileAgeMs?: number,
): string | undefined {
  if (entries.length === 0) return undefined

  const lines: string[] = []
  let used = 0
  for (const entry of entries) {
    const line = stripKeyHeader(entry.value)
    // budget 是注入上限：超出的条目直接丢弃，避免超长记忆挤占上下文
    if (used + line.length > budget) break
    lines.push(line)
    used += line.length
  }
  if (lines.length === 0) return undefined

  const header = '<memories>'
  const footer = fileAgeMs && fileAgeMs > 24 * 60 * 60 * 1000
    ? '\n> This memory is ' + Math.round(fileAgeMs / (24 * 60 * 60 * 1000)) + ' days old. Verify against current code.'
    : ''
  const footer2 = '</memories>'

  return header + '\n' + lines.join('\n') + footer + '\n' + footer2
}

/**
 * E1 时效衰减因子：记忆越旧，检索权重越低（半衰期默认 30 天）。
 * 通过 GYC_MEMORY_HALF_LIFE_DAYS 配置，<=0 或非法值关闭衰减（返回 1）。
 */
export function memoryDecayFactor(ageMs: number, halfLifeDays = 30): number {
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0) return 1
  const ageDays = Math.max(0, ageMs) / (24 * 60 * 60 * 1000)
  return Math.pow(0.5, ageDays / halfLifeDays)
}

// 无语义信号的提示（寒暄/确认/斜杠命令）——跳过记忆检索，避免陈旧上下文带偏一词回复。
// 与 hermes memory_provider.TRIVIAL_PROMPT_RE 对齐：锚定 + 仅允许尾部标点，
// 因此 "k8s"/"yolo"/"note" 不命中，而 "hi!"/"thanks :)"/"done???" 命中。
const TRIVIAL_PROMPT_RE = new RegExp(
  "^(yes|no|ok|okay|sure|thanks|thank you|y|n|yep|nope|yeah|nah|" +
    "hi|hey|hello|yo|sup|" +
    "continue|go ahead|do it|proceed|got it|cool|nice|great|done|next|lgtm|k|" +
    "继续|好的|好|嗯|收到|明白|知道了|可以|行|谢谢|多谢|没问题|辛苦了)" +
    "[\\s!?.:;,\"'~\\u2018\\u2019\\u201c\\u201d\\u2014\\u2013\\u2026()\\[\\]{}<>*&^%$#@!+=`\\u00a0" +
    "\\u3000-\\u303F\\uFF01-\\uFF65]*$",
  "i",
)

/** 空输入、斜杠命令、以及纯寒暄/确认都视为「无检索价值」。 */
export function isTrivialPrompt(text: string | undefined): boolean {
  const stripped = (text ?? "").trim()
  if (!stripped || stripped.startsWith("/")) return true
  return TRIVIAL_PROMPT_RE.test(stripped)
}

/** Search memories by keyword relevance with time decay (recent memory ranks higher). */
export async function searchMemories(query: string, limit = 20): Promise<MemoryEntry[]> {
  const trimmed = query.trim()
  if (!trimmed) return []

  const tokens = Array.from(
    new Set(
      trimmed
        .toLowerCase()
        .split(/[^\p{L}\p{N}_-]+/u)
        .filter((token) => token.length >= 2),
    ),
  )
  if (tokens.length === 0) return []

  const entries = await readMemoriesCached()
  // E1 时效衰减：以记忆文件 mtime 为时间基准，越旧权重越低（同相关度下近期优先）
  const info = await getMemoryFileInfo().catch((cause) => {
    logWarn("memory.memory-bridge", "读取记忆文件信息失败", { cause: String(cause) })
    return null
  })
  const configured = Number(process.env.GYC_MEMORY_HALF_LIFE_DAYS ?? "30")
  const decay = info ? memoryDecayFactor(Date.now() - info.mtimeMs, configured) : 1
  const scored: Array<{ entry: MemoryEntry; score: number }> = []
  for (const entry of entries) {
    const haystack = `${entry.key}\n${stripKeyHeader(entry.value)}`.toLowerCase()
    let score = 0
    for (const token of tokens) {
      if (haystack.includes(token)) score++
    }
    if (score > 0) scored.push({ entry, score: score * decay })
  }

  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map((item) => item.entry)
}

/** Default token budget for memory injection (1000 tokens ≈ 4000 chars).
 * 对齐 hermes（2200 字符）量级的最小可用集：检索结果已按相关分排序，预算只
 * 取 top 条目——填不满不硬凑，降低每轮固定注入字节（T1 token 优化）。 */
export const MEMORY_INJECTION_BUDGET = 4000

/** Get the age of the memory file in milliseconds. */
export async function getMemoryAgeMs(): Promise<number | undefined> {
  const info = await getMemoryFileInfo()
  if (!info) return undefined
  return Date.now() - info.mtimeMs
}