// 谷总画像层：跨会话累积的稳定偏好与身份信息。
//
// 与 memory-bridge.ts 的会话记忆文件是**两层不同的东西**：
//   - 记忆文件记「发生过什么」——事实、决策、本次任务的经验，纯 FIFO 淘汰；
//   - 画像层记「谷总是谁、偏好如何」——超限时优先保留偏好类条目而非最旧条目。
//
// 落盘位置与 memory-bridge 同一套解析顺序（`$GYC_HOME/memory/USER.md`），因此它
// 与记忆文件是兄弟文件而非同一份。注意 Hermes 自己的画像是
// `$HERMES_HOME/memories/USER.md`（memories 复数），与本文件的 `memory`（单数）
// 不同目录，不会互相覆盖。

import { mkdir, readFile, rename, rm, writeFile } from "fs/promises"
import path from "path"
import { createFileLock } from "./file-lock"
import { gycMemoryHome } from "./home"
import { logWarn } from "@core/observability/log-error"

/** 条目分隔符，与 memory-bridge.ts 保持一致。 */
const SEP = "\n§\n"

/** 画像层字符上限，对齐 Hermes 的 USER.md 限额（1375），取整便于文案。 */
export const USER_CHAR_LIMIT = 1_400 // knip:ignore（与 USER_MODEL_INJECTION_BUDGET 数值相等但语义不同：前者是上限，后者是预算）

/** 注入系统提示的字符预算，与上限一致——画像层本身就很小，无需二次裁剪。 */
export const USER_MODEL_INJECTION_BUDGET = USER_CHAR_LIMIT // knip:ignore（与 USER_CHAR_LIMIT 数值相等但语义不同：前者是上限，后者是预算）

export interface UserModelEntry {
  key: string
  value: string
  tags: string[]
}

// 偏好判定信号。这是「进画像层还是进记忆层」的唯一判据，extract.ts 也复用它，
// 避免两处各写一套规则而漂移。
const PREFERENCE_SIGNALS = [
  "不要",
  "别",
  "一律",
  "禁止",
  "必须",
  "偏好",
  "风格",
  "称呼",
  "prefer",
  "always",
  "never",
  "don't",
  "do not",
]

/** 该条目是否描述了谷总的偏好 / 风格 / 交互约定（而非一次性事实）。 */
export function isPreferenceEntry(text: string): boolean {
  const lowered = text.toLowerCase()
  return PREFERENCE_SIGNALS.some((signal) => lowered.includes(signal.toLowerCase()))
}

/**
 * 任务指令特征：含文件路径、工具名、测试编号、验证命令等，属一次性任务约束
 * 而非稳定偏好。此前「必须复用 Git.Service」这类任务指令因含「必须」被
 * isPreferenceEntry 误判进画像层，导致每次会话经 <about-owner> 注入任务清单
 * 污染新会话（模型被带偏去执行历史任务）。
 */
function isTaskDirective(text: string): boolean {
  return /(?:\\|\/|\.ts\b|\.md\b|git_|Git\.|H-\d|S-\d|\bTDD\b|bun test|tsc|git commit|Tool\.|snapshot|D:)/i.test(
    text,
  )
}

/** 抽取结果的分流判据：任务指令优先归记忆层；偏好进画像层；其余归记忆层（保守）。 */
export function classifyMemoryTarget(text: string): "user" | "memory" {
  if (isTaskDirective(text)) return "memory"
  return isPreferenceEntry(text) ? "user" : "memory"
}

function memoryDir(): string {
  return path.join(gycMemoryHome(), "memory")
}

/** 画像层文件路径。无参数时保持当前全局路径（memory/USER.md），向后兼容；
 * 传入 projectID/agentID 时进入 memory/<projectID>/<agentID>/USER.md，
 * 实现按项目/代理范围的画像隔离（T5/T7）。 */
export function userModelPath(projectID?: string, agentID?: string): string {
  const base = path.join(gycMemoryHome(), "memory")
  if (projectID === undefined && agentID === undefined) return path.join(base, "USER.md")
  const scopeProject = projectID ?? "global"
  const scopeAgent = agentID ?? "default"
  return path.join(base, scopeProject, scopeAgent, "USER.md")
}

function normalizeForDedupe(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim()
}
// 进程内串行化读改写：两个会话各自 fork 的抽取可能同时落盘画像层。
let writeQueue: Promise<unknown> = Promise.resolve()

async function atomicWrite(file: string, content: string): Promise<void> {
  // 临时名带 pid 与随机后缀：只用 Date.now() 时同一毫秒内的两次写入会撞名，
  // 后一次 rename 会因前一次已搬走而 ENOENT。
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`
  await writeFile(tmp, content, "utf-8")
  try {
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {
      // rename 原始错误紧邻重抛，临时文件残留不掩盖真因
    })
    throw error
  }
}

function parse(content: string): UserModelEntry[] {
  return content
    .split(SEP)
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
    .map((block, index) => ({ key: `user_${index}`, value: block, tags: block.match(/#\w+/g) ?? [] }))
}

/** 读画像条目。文件缺失或损坏都返回空数组——画像层是尽力而为的，不阻断会话。 */
export async function readUserModel(projectID?: string, agentID?: string): Promise<UserModelEntry[]> {
  try {
    const content = await readFile(userModelPath(projectID, agentID), "utf-8")
    return parse(content)
  } catch {
    return []
  }
}

// 画像层每轮循环都会被读取，用一层短 TTL 缓存避免重复读盘。
// 缓存按作用域键，避免不同项目/代理的画像互相读脏；写入后立即失效。
let cached: { time: number; value: UserModelEntry[]; scope: string } | undefined
const CACHE_TTL_MS = 30_000

export async function readUserModelCached(projectID?: string, agentID?: string): Promise<UserModelEntry[]> {
  const scope = `${projectID ?? ""}|${agentID ?? ""}`
  if (cached !== undefined && cached.scope === scope && Date.now() - cached.time < CACHE_TTL_MS) return cached.value
  const value = await readUserModel(projectID, agentID)
  cached = { time: Date.now(), value, scope }
  return value
}

/**
 * 去重后执行字符上限。
 *
 * 超限时**不**做纯 FIFO：先尽量保留偏好类条目，再用剩余预算按「新的优先」补事实类
 * 条目，最后按原有先后顺序输出。这是画像层与记忆层的关键区别——旧偏好比新事实更
 * 值得留。
 */
export function enforceLimit(
  entries: readonly UserModelEntry[],
  limit: number = USER_CHAR_LIMIT,
): UserModelEntry[] {
  const seen = new Set<string>()
  const unique: Array<{ entry: UserModelEntry; index: number }> = []
  for (const [index, entry] of entries.entries()) {
    const key = normalizeForDedupe(entry.value)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push({ entry, index })
  }

  const cost = (entry: UserModelEntry) => entry.value.length + SEP.length
  const total = unique.reduce((sum, item) => sum + cost(item.entry), 0)
  if (total <= limit) return unique.map((item) => item.entry)

  const preferred = unique.filter((item) => isPreferenceEntry(item.entry.value))
  const factual = unique.filter((item) => !isPreferenceEntry(item.entry.value))

  const kept = new Set<number>()
  let budget = 0

  for (const item of preferred) {
    const itemCost = cost(item.entry)
    if (budget + itemCost > limit) continue
    budget += itemCost
    kept.add(item.index)
  }
  for (let i = factual.length - 1; i >= 0; i--) {
    const item = factual[i]!
    const itemCost = cost(item.entry)
    if (budget + itemCost > limit) continue
    budget += itemCost
    kept.add(item.index)
  }

  return unique.filter((item) => kept.has(item.index)).map((item) => item.entry)
}

/** 追加一条画像条目：去重、执行上限、原子落盘。返回落盘后的全部条目。 */
export async function writeUserModel(
  entry: string,
  projectID?: string,
  agentID?: string,
): Promise<UserModelEntry[]> {
  const run = async (): Promise<UserModelEntry[]> => {
    const value = entry.trim()
    if (value.length === 0) return readUserModel(projectID, agentID)

    // 跨进程文件锁：与 memory-bridge 的记忆写入同一套保护。进程内 writeQueue 只
    // 串行化单实例，多开几个 gyc 会话时画像层同样是「读 → 改 → 写」，没有这把锁
    // 会互相覆盖丢更新。
    const fileLock = createFileLock(userModelPath(projectID, agentID))
    return fileLock.withLock(async () => {
      const existing = await readUserModel(projectID, agentID)
      const next = enforceLimit([
        ...existing,
        { key: `user_${existing.length}`, value, tags: value.match(/#\w+/g) ?? [] },
      ])

      const targetDir = path.dirname(userModelPath(projectID, agentID))
      await mkdir(targetDir, { recursive: true })
      await atomicWrite(userModelPath(projectID, agentID), next.map((item) => item.value).join(SEP) + SEP)
      cached = undefined
      return next
    })
  }

  // 串行化：并发的读改写会互相覆盖，串行后每次都在最新快照上追加。
  const result = writeQueue.then(run, run)
  writeQueue = result.catch((cause) => {
    logWarn("memory.user-model", "写队列失败", { cause: String(cause) })
    return undefined
  })
  return result
}

/**
 * 渲染成系统提示片段。空画像返回 undefined（不注入空段落）。
 * 与记忆段用不同的标签包裹，便于模型区分「这是谁」与「发生过什么」。
 */
export function formatUserModelForPrompt(
  entries: readonly UserModelEntry[],
  budget: number = USER_MODEL_INJECTION_BUDGET,
): string | undefined {
  if (entries.length === 0) return undefined

  const lines: string[] = []
  let total = 0
  for (const entry of entries) {
    const line = `${entry.value}\n`
    if (total + line.length > budget && lines.length > 0) break
    lines.push(line)
    total += line.length
  }
  if (lines.length === 0) return undefined

  return ["<about-owner>", "谷总画像（跨会话累积）：", ...lines.map((line) => `- ${line.trimEnd()}`), "</about-owner>"].join(
    "\n",
  )
}
