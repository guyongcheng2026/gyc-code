// P2 撤销/重做：索引计算 + 真实备份链逐级回退与前进
import { afterEach, describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { mkdtemp, readFile, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { backup } from "../tool/file-backup"
import { nextIndex, redoFile, undoFile } from "./undo"

const roots: string[] = []
async function fresh() {
  const root = await mkdtemp(path.join(tmpdir(), "gyc-undo-"))
  roots.push(root)
  const file = path.join(root, "note.txt")
  return { root, file }
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })))
})

describe("nextIndex", () => {
  it("undo 逐步回退，下限 0", () => {
    expect(nextIndex(3, 4, 1, "undo")).toBe(2)
    expect(nextIndex(0, 4, 1, "undo")).toBeNull()
  })
  it("redo 逐步前进，上限 total-1", () => {
    expect(nextIndex(0, 4, 1, "redo")).toBe(1)
    expect(nextIndex(3, 4, 1, "redo")).toBeNull()
  })
  it("空链或非法步数返回 null", () => {
    expect(nextIndex(0, 0, 1, "undo")).toBeNull()
    expect(nextIndex(1, 3, 0, "undo")).toBeNull()
  })
})

describe("undoFile / redoFile（真实备份链）", () => {
  it("连续 undo 逐级回退，redo 逐级前进", async () => {
    const { root, file } = await fresh()
    await writeFile(file, "v1", "utf8")
    await Effect.runPromise(backup(file, { root })) // 快照 v1
    await writeFile(file, "v2", "utf8")
    await Effect.runPromise(backup(file, { root })) // 快照 v2
    await writeFile(file, "v3", "utf8")

    const u1 = await undoFile(file, { root })
    expect(u1.ok).toBe(true)
    expect(await readFile(file, "utf8")).toBe("v2")

    const u2 = await undoFile(file, { root })
    expect(u2.ok).toBe(true)
    expect(await readFile(file, "utf8")).toBe("v1")

    const u3 = await undoFile(file, { root })
    expect(u3.ok).toBe(false)

    const r1 = await redoFile(file, { root })
    expect(r1.ok).toBe(true)
    expect(await readFile(file, "utf8")).toBe("v2")

    const r2 = await redoFile(file, { root })
    expect(r2.ok).toBe(false)
  })

  it("无备份时明确失败", async () => {
    const { root, file } = await fresh()
    await writeFile(file, "x", "utf8")
    const r = await undoFile(file, { root })
    expect(r.ok).toBe(false)
    expect(r.message).toContain("没有备份")
  })
})
