// 记忆写审批门：后台抽取 / 委派沉淀先落到「待审区」，人工批准后才进入记忆文件。
// 与 hermes memory.write_approval 对齐。默认关闭（GYC_MEMORY_WRITE_APPROVAL=1 开启），
// 开启后自动写入不再直达记忆，避免模型噪声无声污染长期记忆。
// 容错原则：待审区读写失败一律降级为「直接写入」或空表，绝不阻塞抽取主流程。
import { mkdir, readFile, rename, writeFile } from "fs/promises"
import path from "path"
import { logWarn } from "@core/observability/log-error"
import { createFileLock } from "./file-lock"
import { getMemoryDir, writeMemoryFile } from "./memory-bridge"

export type PendingSource = "extraction" | "delegation" | "unknown"

export interface PendingMemory {
  id: string
  content: string
  createdAt: number
  source: PendingSource
}

/** 审批门开关：显式 env 优先，默认关闭（保持历史行为零影响）。 */
export function writeApprovalEnabled(): boolean {
  return process.env.GYC_MEMORY_WRITE_APPROVAL === "1"
}

export function pendingPath(): string {
  return path.join(getMemoryDir(), "pending.json")
}

interface StoreShape {
  version: number
  items: PendingMemory[]
}

const STORE_VERSION = 1
const MAX_PENDING = 200

function isItem(value: unknown): value is PendingMemory {
  if (value === null || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  return (
    typeof v.id === "string" &&
    typeof v.content === "string" &&
    typeof v.createdAt === "number" &&
    (v.source === "extraction" || v.source === "delegation" || v.source === "unknown")
  )
}

async function readStore(): Promise<StoreShape> {
  try {
    const raw = await readFile(pendingPath(), "utf-8")
    const parsed = JSON.parse(raw) as Partial<StoreShape>
    if (parsed && Array.isArray(parsed.items)) {
      return { version: STORE_VERSION, items: parsed.items.filter(isItem) }
    }
  } catch {
    // 不存在或损坏：视为空
  }
  return { version: STORE_VERSION, items: [] }
}

async function writeStore(store: StoreShape): Promise<void> {
  const file = pendingPath()
  await mkdir(path.dirname(file), { recursive: true })
  const lock = createFileLock(file)
  await lock.withLock(async () => {
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify({ version: STORE_VERSION, items: store.items.slice(-MAX_PENDING) }, null, 2), "utf-8")
    await rename(tmp, file)
  })
}

export async function readPending(): Promise<PendingMemory[]> {
  return (await readStore()).items
}

let counter = 0
function nextId(now: number): string {
  counter += 1
  return `pm_${now}_${counter}`
}

/** 暂存一条待审记忆。失败返回 undefined（调用方据此降级为直接写入）。 */
export async function stagePending(input: { content: string; source: PendingSource }): Promise<PendingMemory | undefined> {
  const content = input.content.trim()
  if (!content) return undefined
  const now = Date.now()
  const item: PendingMemory = { id: nextId(now), content, createdAt: now, source: input.source }
  try {
    const store = await readStore()
    store.items.push(item)
    await writeStore(store)
    return item
  } catch (error) {
    logWarn("memory.pending", `暂存待审记忆失败：${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/** 批准一条待审记忆：写入记忆文件并从待审区移除。 */
export async function approvePending(id: string): Promise<boolean> {
  const store = await readStore()
  const index = store.items.findIndex((item) => item.id === id)
  if (index === -1) return false
  const item = store.items[index]!
  try {
    await writeMemoryFile({ key: `approved_${item.createdAt}_${index}`, value: item.content + "\n" }, true)
  } catch (error) {
    logWarn("memory.pending", `写入已批准记忆失败：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
  store.items.splice(index, 1)
  await writeStore(store)
  return true
}

/** 丢弃一条待审记忆。 */
export async function rejectPending(id: string): Promise<boolean> {
  const store = await readStore()
  const index = store.items.findIndex((item) => item.id === id)
  if (index === -1) return false
  store.items.splice(index, 1)
  await writeStore(store)
  return true
}
