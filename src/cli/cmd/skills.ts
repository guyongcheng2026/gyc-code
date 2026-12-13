// gyc skills：列出已沉淀技能及其信任评级、版本与来源。
import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { readFile, readdir } from "fs/promises"
import { Dirent } from "node:fs"
import path from "path"
import { skillsRoot } from "@/learning/paths"

function parseFrontmatter(raw: string): {
  name?: string
  description?: string
  version?: string
  trust?: number
  source?: string
  signed?: boolean
} {
  const text = raw.replace(/\r\n/g, "\n")
  const lines = text.split("\n")
  if (lines[0]?.trim() !== "---") return {}
  let closing = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === "---") {
      closing = index
      break
    }
  }
  if (closing === -1) return {}
  const out: { name?: string; description?: string; version?: string; trust?: number; source?: string; signed?: boolean } = {}
  for (const line of lines.slice(1, closing)) {
    const m = /^([a-zA-Z]+)\s*:\s*(.*)$/.exec(line)
    if (!m) continue
    const key = m[1]
    const val = (m[2] ?? "").trim()
    if (key === "name") out.name = val
    else if (key === "description") out.description = val
    else if (key === "version") out.version = val || undefined
    else if (key === "trust") { const n = Number(val); if (Number.isFinite(n)) out.trust = n }
    else if (key === "source") out.source = val
    else if (key === "signed") out.signed = val === "true"
  }
  return out
}

export const SkillsCommand = effectCmd({
  command: "skills",
  describe: "列出已沉淀技能及其信任评级",
  handler: Effect.fn("Cli.skills")(function* () {
    const root = skillsRoot()
    let entries: Dirent[] = []
    try {
      entries = yield* Effect.promise(() => readdir(root, { withFileTypes: true }))
    } catch {
      entries = []
    }
    const skills: Array<{
      name: string
      description?: string
      version?: string
      trust?: number
      source?: string
      signed?: boolean
    }> = []
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue
      const file = path.join(root, entry.name, "SKILL.md")
      let raw: string
      try {
        raw = yield* Effect.promise(() => readFile(file, "utf-8"))
      } catch {
        continue
      }
      const fm = parseFrontmatter(raw)
      skills.push({
        name: entry.name,
        description: fm.description,
        version: fm.version,
        trust: fm.trust,
        source: fm.source,
        signed: fm.signed,
      })
    }
    skills.sort((a, b) => a.name.localeCompare(b.name))
    process.stdout.write(JSON.stringify(skills, null, 2) + "\n")
  }),
})
