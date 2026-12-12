// 技能库定期备份：$GYC_HOME/skills -> $GYC_HOME/skills-backups/<timestamp>，保留 N 份。
// 与 Hermes curator 的 .curator_backups（keep 5）对齐。备份是安全网：
// 源不存在/为空时跳过，任何失败只告警不抛，绝不影响主流程。
import { cp, mkdir, readdir, rm, stat } from "fs/promises"
import path from "path"
import { logWarn } from "@core/observability/log-error"
import { gycSkillsHome, skillsRoot } from "./paths"

export const DEFAULT_BACKUP_KEEP = 5

export function backupsRoot(root?: string): string {
  return path.join(gycSkillsHome(root), "skills-backups")
}

/** 时间戳目录名：2026-12-12T08-00-00-000Z（去掉冒号与点，Windows 文件名安全）。 */
export function backupStamp(now: Date = new Date()): string {
  return now.toISOString().replace(/[:.]/g, "-")
}

/** 只保留最新 keep 份备份，删除更旧的；返回被删除的目录名。 */
export async function pruneBackups(root: string | undefined, keep = DEFAULT_BACKUP_KEEP): Promise<string[]> {
  const base = backupsRoot(root)
  let entries
  try {
    entries = await readdir(base, { withFileTypes: true })
  } catch {
    return []
  }
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  const removed: string[] = []
  const excess = dirs.length - Math.max(0, keep)
  for (let index = 0; index < excess; index += 1) {
    const name = dirs[index]
    if (name === undefined) continue
    try {
      await rm(path.join(base, name), { recursive: true, force: true })
      removed.push(name)
    } catch (error) {
      logWarn(
        "learning.backup",
        `清理旧备份失败：${name}：${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return removed
}

export interface BackupOptions {
  keep?: number
  now?: Date
}

/**
 * 备份整个技能库。源目录不存在、或只有元数据文件（无技能子目录）时跳过。
 * 返回备份目录路径；未备份时返回 undefined。
 */
export async function backupSkills(root: string | undefined, options: BackupOptions = {}): Promise<string | undefined> {
  const src = skillsRoot(root)
  try {
    const st = await stat(src)
    if (!st.isDirectory()) return undefined
    const children = await readdir(src)
    if (!children.some((name) => !name.startsWith("."))) return undefined
  } catch {
    return undefined
  }

  const keep = options.keep ?? DEFAULT_BACKUP_KEEP
  const dest = path.join(backupsRoot(root), backupStamp(options.now))
  try {
    await mkdir(backupsRoot(root), { recursive: true })
    await cp(src, dest, { recursive: true })
    await pruneBackups(root, keep)
    return dest
  } catch (error) {
    logWarn("learning.backup", `技能库备份失败：${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}
