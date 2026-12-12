import { readFile } from "fs/promises"
import { cmd } from "./cmd"
import { readUsage } from "@/learning/usage"
import { readLedger, rollbackEntry } from "@/learning/ledger"
import { make as makeSkillStore, parseSkillFile } from "@/learning/skill-store"
import { applyTransitions, planTransitions } from "@/learning/lifecycle"
import { backupSkills } from "@/learning/backup"
import { buildLearningGraph, formatLearningGraph } from "@/learning/graph"
import { gycSkillsHome, skillFile, skillsRoot } from "@/learning/paths"
import { readMemories } from "@/memory/memory-bridge"
import { logError } from "@core/observability/log-error"

/** 技能沉淀闭环的运维入口：查看账本、回滚单次变更、归档与恢复技能。 */
export const LearningCommand = cmd({
  command: "learning",
  describe: "技能沉淀闭环：查看 / 回滚 / 归档 / 生命周期",
  builder: (yargs) =>
    yargs
      .command({
        command: "status",
        describe: "查看自建技能库概况",
        handler: async () => {
          const root = gycSkillsHome()
          const store = makeSkillStore(root)
          const usage = await readUsage(root)
          const ledger = await readLedger(root)
          const names = await store.list()
          const entries = Object.values(usage)
          const pinned = entries.filter((entry) => entry.pinned).length
          const stale = entries.filter((entry) => entry.state === "stale").length
          const archived = entries.filter((entry) => entry.state === "archived").length
          const last = ledger[ledger.length - 1]

          console.log(`技能根目录: ${skillsRoot(root)}`)
          console.log(`自建技能: ${names.length}`)
          console.log(`状态分布: active ${names.length - stale - archived} / stale ${stale} / archived ${archived}`)
          console.log(`pinned: ${pinned}`)
          console.log(`账本条目: ${ledger.length}`)
          console.log(`最近一次变更: ${last ? `${last.ts} ${last.action} ${last.skill}` : "无"}`)
        },
      })
      .command({
        command: "usage",
        describe: "按最近活动时间列出用量",
        handler: async () => {
          const usage = await readUsage(gycSkillsHome())
          const rows = Object.entries(usage).toSorted((a, b) => b[1].lastActivityAt - a[1].lastActivityAt)
          if (rows.length === 0) {
            console.log("尚无用量记录。")
            return
          }
          for (const [name, entry] of rows) {
            const stamp = new Date(entry.lastActivityAt).toISOString().slice(0, 19).replace("T", " ")
            console.log(
              `${name}\t${entry.origin}\t${entry.state}${entry.pinned ? " (pinned)" : ""}\t` +
                `use ${entry.useCount} / view ${entry.viewCount} / patch ${entry.patchCount}\t${stamp}`,
            )
          }
        },
      })
      .command({
        command: "rollback <id>",
        describe: "回滚账本中某一次技能变更",
        builder: (inner) =>
          inner.positional("id", { type: "string", demandOption: true, describe: "账本条目 id" }),
        handler: async (argv) => {
          // 回滚是唯一 fail-closed 的操作：失败必须以非零退出码收场。
          try {
            await rollbackEntry(gycSkillsHome(), argv.id as string)
            console.log(`已回滚账本条目 ${argv.id}。`)
          } catch (error) {
            logError("cli.learning", error, { id: argv.id })
            process.exitCode = 1
          }
        },
      })
      .command({
        command: "archive <name>",
        describe: "手工归档一个自建技能",
        builder: (inner) =>
          inner.positional("name", { type: "string", demandOption: true, describe: "技能名" }),
        handler: async (argv) => {
          const name = argv.name as string
          const result = await makeSkillStore(gycSkillsHome()).archive({ name, sessionId: "cli", reason: "manual" })
          if (result.ok) {
            console.log(`已归档 ${name}。`)
            return
          }
          const failed = result as { reason: string; message: string }
          logError("cli.learning", `归档失败: ${failed.reason} ${failed.message}`, { name })
          process.exitCode = 1
        },
      })
      .command({
        command: "restore <name>",
        describe: "从归档区恢复一个技能",
        builder: (inner) =>
          inner.positional("name", { type: "string", demandOption: true, describe: "技能名" }),
        handler: async (argv) => {
          const name = argv.name as string
          const result = await makeSkillStore(gycSkillsHome()).restore({ name, sessionId: "cli" })
          if (result.ok) {
            console.log(`已恢复 ${name}。`)
            return
          }
          const failed = result as { reason: string; message: string }
          logError("cli.learning", `恢复失败: ${failed.reason} ${failed.message}`, { name })
          process.exitCode = 1
        },
      })
      .command({
        command: "backup",
        describe: "备份技能库（保留最近 5 份）",
        handler: async () => {
          const dest = await backupSkills(gycSkillsHome())
          if (dest === undefined) {
            console.log("技能库为空或不存在，跳过备份。")
            return
          }
          console.log(`已备份到 ${dest}`)
        },
      })
      .command({
        command: "graph",
        describe: "以文本图谱展示技能与记忆的关联",
        handler: async () => {
          const root = gycSkillsHome()
          const store = makeSkillStore(root)
          const names = await store.list()
          const skills: Array<{ name: string; description: string; body: string }> = []
          for (const name of names) {
            try {
              const parsed = parseSkillFile(await readFile(skillFile(root, name), "utf-8"))
              skills.push({ name, description: parsed.description, body: parsed.body })
            } catch {
              // 单个技能文件读不到就跳过，不让整个图谱命令失败
            }
          }
          const usage = await readUsage(root)
          const memories = await readMemories()
          console.log(formatLearningGraph(buildLearningGraph({ skills, usage, memories })))
        },
      })
      .command({
        command: "tick",
        describe: "备份技能库并按闲置时长推进生命周期（stale 30 天 / archive 90 天）",
        handler: async () => {
          const root = gycSkillsHome()
          // 先备份再动状态：自动转换前留一份可回滚的快照（失败只告警，不阻断）。
          const backup = await backupSkills(root)
          if (backup !== undefined) console.log(`已备份技能库到 ${backup}`)
          const transitions = planTransitions(await readUsage(root), { now: Date.now() })
          if (transitions.length === 0) {
            console.log("无需变更。")
            return
          }
          await applyTransitions(root, transitions)
          for (const transition of transitions) {
            console.log(`${transition.name} -> ${transition.to}`)
          }
        },
      })
      .demandCommand(),
  async handler() {},
})
