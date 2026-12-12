// 技能库备份与保留策略单测。
import { afterEach, describe, expect, it } from "bun:test"
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { backupsRoot, backupSkills, pruneBackups } from "./backup"
import { skillsRoot } from "./paths"

const roots: string[] = []

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "gyc-backup-"))
  roots.push(root)
  return root
}

afterEach(async () => {
  const pending = roots.splice(0)
  await Promise.all(pending.map((root) => rm(root, { recursive: true, force: true })))
})

async function seedSkill(root: string, name: string): Promise<void> {
  const dir = path.join(skillsRoot(root), name)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: demo\n---\n\nbody\n`, "utf-8")
}

async function listDirs(target: string): Promise<string[]> {
  try {
    const entries = await readdir(target, { withFileTypes: true })
    return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort()
  } catch {
    return []
  }
}

describe("backupSkills", () => {
  it("技能库为空时跳过（返回 undefined）", async () => {
    const root = await freshRoot()
    expect(await backupSkills(root)).toBeUndefined()
  })

  it("备份整个技能库并保留内容", async () => {
    const root = await freshRoot()
    await seedSkill(root, "alpha")
    const dest = await backupSkills(root, { now: new Date("2026-12-12T08:00:00Z") })
    expect(dest).toBeDefined()
    expect((await stat(path.join(dest!, "alpha", "SKILL.md"))).isFile()).toBe(true)
    expect(await listDirs(backupsRoot(root))).toEqual(["2026-12-12T08-00-00-000Z"])
  })

  it("超过保留份数时删除最旧的", async () => {
    const root = await freshRoot()
    await seedSkill(root, "alpha")
    for (let i = 1; i <= 3; i += 1) {
      await backupSkills(root, { keep: 2, now: new Date(`2026-12-12T0${i}:00:00Z`) })
    }
    const dirs = await listDirs(backupsRoot(root))
    expect(dirs.length).toBe(2)
    expect(dirs).toEqual(["2026-12-12T02-00-00-000Z", "2026-12-12T03-00-00-000Z"])
  })
})

describe("pruneBackups", () => {
  it("备份根不存在时安全返回空数组", async () => {
    const root = await freshRoot()
    expect(await pruneBackups(root, 5)).toEqual([])
  })

  it("keep 为 0 时清空全部备份", async () => {
    const root = await freshRoot()
    await seedSkill(root, "alpha")
    await backupSkills(root, { keep: 5, now: new Date("2026-12-12T01:00:00Z") })
    await backupSkills(root, { keep: 5, now: new Date("2026-12-12T02:00:00Z") })
    const removed = await pruneBackups(root, 0)
    expect(removed.length).toBe(2)
    expect(await listDirs(backupsRoot(root))).toEqual([])
  })
})
