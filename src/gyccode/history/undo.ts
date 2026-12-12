// P2 会话级撤销/重做：基于 file-backup 的备份链实现逐级 undo/redo。
// 与 file-backup.rollback（只回最近一份）不同：本模块维护每文件在备份链上的
// 当前位置（undo-state.json），支持连续 undo 逐级回退、redo 逐级前进。
import { existsSync } from "node:fs"
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import * as FileBackup from "../tool/file-backup"

export type UndoOutcome = { ok: boolean; message: string; index?: number; total?: number }

type StateFile = Record<string, number>

const STATE_NAME = "undo-state.json"

const statePath = (root: string) => path.join(root, STATE_NAME)

async function loadState(root: string): Promise<StateFile> {
  try {
    const raw = JSON.parse(await readFile(statePath(root), "utf8")) as unknown
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {}
    const out: StateFile = {}
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

async function saveState(root: string, state: StateFile): Promise<void> {
  await mkdir(root, { recursive: true })
  // 审查修复：清理死键（目标文件已不存在）并限制条目总数，避免状态文件无限膨胀
  const entries = Object.entries(state)
    .filter(([file]) => existsSync(file))
    .slice(-2000)
  // 原子写：临时文件 + rename，避免并发/崩溃留下半截 JSON 导致历史指针全丢
  const target = statePath(root)
  const tmp = `${target}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(Object.fromEntries(entries), null, 2), "utf8")
  await rename(tmp, target)
}

/**
 * 计算目标索引（纯函数，便于单测）：
 * - undo：current - steps，下限 0（0 = 最早一份备份）；
 * - redo：current + steps，上限 total - 1（备份链内前进）。
 * 返回 null 表示越界（无可撤销/重做）。
 */
export function nextIndex(current: number, total: number, steps: number, dir: "undo" | "redo"): number | null {
  if (total <= 0 || steps <= 0) return null
  const target = dir === "undo" ? current - steps : current + steps
  if (target < 0) return null
  if (dir === "redo" && target > total - 1) return null
  return target
}

async function listEntries(file: string, root: string) {
  return Effect.runPromise(FileBackup.list(file, { root }))
}

async function applyEntry(file: string, entry: FileBackup.BackupEntry): Promise<boolean> {
  try {
    if (entry.absent) {
      await rm(file, { force: true })
      return true
    }
    await mkdir(path.dirname(file), { recursive: true })
    await copyFile(entry.path, file)
    return true
  } catch {
    return false
  }
}

/** 撤销该文件最近的 steps 次改动（恢复到备份链更早的位置）。 */
export async function undoFile(
  file: string,
  options?: { steps?: number; root?: string },
): Promise<UndoOutcome> {
  const root = options?.root ?? FileBackup.DEFAULT_ROOT
  const steps = options?.steps ?? 1
  const entries = await listEntries(file, root)
  if (entries.length === 0) return { ok: false, message: "该文件没有备份记录，无法撤销" }
  const state = await loadState(root)
  // 审查修复：备份可能被 prune，先把旧指针钳到 [0, entries.length]，避免越界读取 undefined
  const stored = state[file] ?? entries.length
  const current = Math.min(Math.max(stored, 0), entries.length)
  const target = nextIndex(current, entries.length, steps, "undo")
  if (target === null) return { ok: false, message: "已到最早的备份，无法继续撤销", index: current, total: entries.length }
  const entry = entries[target]
  if (!entry) return { ok: false, message: "备份已被清理，无法恢复到该位置", index: target, total: entries.length }
  const applied = await applyEntry(file, entry)
  if (!applied) return { ok: false, message: "恢复备份失败（文件可能被占用）" }
  state[file] = target
  await saveState(root, state)
  return {
    ok: true,
    message: `已撤销 ${steps} 步：恢复到备份 ${target + 1}/${entries.length}`,
    index: target,
    total: entries.length,
  }
}

/** 重做该文件最近的 steps 次撤销（在备份链内前进）。 */
export async function redoFile(file: string, options?: { steps?: number; root?: string }): Promise<UndoOutcome> {
  const root = options?.root ?? FileBackup.DEFAULT_ROOT
  const steps = options?.steps ?? 1
  const entries = await listEntries(file, root)
  if (entries.length === 0) return { ok: false, message: "该文件没有备份记录，无法重做" }
  const state = await loadState(root)
  const current = state[file] ?? entries.length
  const target = nextIndex(current, entries.length, steps, "redo")
  if (target === null) return { ok: false, message: "已到最新的备份位置，无法继续重做", index: current, total: entries.length }
  const applied = await applyEntry(file, entries[target]!)
  if (!applied) return { ok: false, message: "恢复备份失败（文件可能被占用）" }
  state[file] = target
  await saveState(root, state)
  return {
    ok: true,
    message: `已重做 ${steps} 步：当前备份 ${target + 1}/${entries.length}`,
    index: target,
    total: entries.length,
  }
}
