// 技能 description 上限（60 字符）的硬校验单测。
import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { isValidSkillDescription, MAX_SKILL_DESCRIPTION_CHARS } from "./paths"
import { make } from "./skill-store"
import type { ApplyResult } from "./skill-store"

function reasonOf(result: ApplyResult): string | undefined {
  return "reason" in result ? result.reason : undefined
}

const roots: string[] = []

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "gyc-desc-"))
  roots.push(root)
  return root
}

afterEach(async () => {
  const pending = roots.splice(0)
  await Promise.all(pending.map((root) => rm(root, { recursive: true, force: true })))
})

describe("isValidSkillDescription", () => {
  it("接受不超过上限的单行描述", () => {
    expect(isValidSkillDescription("Search arXiv papers by keyword.")).toBe(true)
    expect(isValidSkillDescription("a".repeat(MAX_SKILL_DESCRIPTION_CHARS))).toBe(true)
  })

  it("拒绝空、超长、非字符串", () => {
    expect(isValidSkillDescription("")).toBe(false)
    expect(isValidSkillDescription("   ")).toBe(false)
    expect(isValidSkillDescription("a".repeat(MAX_SKILL_DESCRIPTION_CHARS + 1))).toBe(false)
    expect(isValidSkillDescription(undefined)).toBe(false)
    expect(isValidSkillDescription(123)).toBe(false)
  })

  it("多行会先压成单行再计长度", () => {
    expect(isValidSkillDescription("line one\nline two")).toBe(true)
    expect(isValidSkillDescription("x\n" + "y".repeat(MAX_SKILL_DESCRIPTION_CHARS))).toBe(false)
  })
})

describe("skill-store description 闸门", () => {
  it("create 超长描述被拒绝", async () => {
    const root = await freshRoot()
    const store = make(root)
    const result = await store.create({
      name: "too-long-desc",
      description: "a".repeat(MAX_SKILL_DESCRIPTION_CHARS + 1),
      body: "body",
      sessionId: "s1",
    })
    expect(result.ok).toBe(false)
    expect(reasonOf(result)).toBe("description-too-long")
  })

  it("create 合规描述成功", async () => {
    const root = await freshRoot()
    const store = make(root)
    const result = await store.create({
      name: "good-desc",
      description: "Short one-line capability.",
      body: "body",
      sessionId: "s1",
    })
    expect(result.ok).toBe(true)
  })

  it("patch 超长描述被拒绝（先读后写通过）", async () => {
    const root = await freshRoot()
    const store = make(root)
    const created = await store.create({ name: "sample-desc", description: "Short.", body: "body", sessionId: "s1" })
    expect(created.ok).toBe(true)
    await store.read("sample-desc")
    const result = await store.patch({
      name: "sample-desc",
      description: "a".repeat(MAX_SKILL_DESCRIPTION_CHARS + 5),
      sessionId: "s1",
    })
    expect(result.ok).toBe(false)
    expect(reasonOf(result)).toBe("description-too-long")
  })
})
