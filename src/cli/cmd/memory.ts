import { cmd } from "./cmd"
import { readMemories, writeMemoryFile, syncMemories, MEMORY_INJECTION_BUDGET } from "@/memory/memory-bridge"
import { approvePending, readPending, rejectPending, writeApprovalEnabled } from "@/memory/pending"

export const MemoryCommand = cmd({
  command: "memory",
  describe: "管理跨会话记忆",
  builder: (yargs) =>
    yargs
      .command({
        command: "read",
        describe: "读取已存储的记忆",
        handler: async () => {
          const memories = await readMemories()
          if (memories.length === 0) {
            console.log("未找到任何记忆。")
            return
          }
          // 字符预算显示：记忆索引每会话注入，总量与注入预算的对比是 token 成本信号。
          const totalChars = memories.reduce((sum, m) => sum + m.key.length + m.value.length, 0)
          const ratio = ((totalChars / MEMORY_INJECTION_BUDGET) * 100).toFixed(0)
          console.log(
            `Memories (${memories.length}) — ${totalChars.toLocaleString()} chars / ${MEMORY_INJECTION_BUDGET.toLocaleString()} 注入预算（${ratio}%）:`,
          )
          for (const m of memories) {
            console.log(`\n${m.key}:`)
            console.log(m.value.slice(0, 200))
            if (m.value.length > 200) console.log("...")
          }
        },
      })
      .command({
        command: "write <key> <value..>",
        describe: "写入一条记忆",
        builder: (yargs) =>
          yargs
            .positional("key", { type: "string", demandOption: true, describe: "记忆键" })
            .positional("value", { type: "string", array: true, demandOption: true, describe: "记忆值" }),
        handler: async (argv) => {
          await writeMemoryFile({
            key: argv.key as string,
            value: (argv.value as string[]).join(" "),
          })
          console.log(`Memory "${argv.key}" saved.`)
        },
      })
      .command({
        command: "sync",
        describe: "同步所有记忆",
        handler: async () => {
          await syncMemories()
          console.log("Memories synced.")
        },
      })
      .command({
        command: "pending",
        describe: "列出待审记忆（GYC_MEMORY_WRITE_APPROVAL=1 时后台抽取先入待审区）",
        handler: async () => {
          const items = await readPending()
          const state = writeApprovalEnabled() ? "开启" : "关闭"
          if (items.length === 0) {
            console.log(`无待审记忆（写审批门：${state}）。`)
            return
          }
          console.log(`待审记忆 ${items.length} 条（写审批门：${state}）：`)
          for (const item of items) {
            const stamp = new Date(item.createdAt).toISOString().slice(0, 19).replace("T", " ")
            console.log(`\n${item.id}  [${item.source}] ${stamp}`)
            console.log(item.content.slice(0, 200) + (item.content.length > 200 ? "..." : ""))
          }
        },
      })
      .command({
        command: "approve <id>",
        describe: "批准一条待审记忆，写入记忆文件",
        builder: (inner) => inner.positional("id", { type: "string", demandOption: true, describe: "待审条目 id" }),
        handler: async (argv) => {
          const ok = await approvePending(argv.id as string)
          if (!ok) {
            console.error(`批准失败：未找到待审条目 ${argv.id}`)
            process.exitCode = 1
            return
          }
          console.log(`已批准并写入记忆：${argv.id}`)
        },
      })
      .command({
        command: "reject <id>",
        describe: "丢弃一条待审记忆",
        builder: (inner) => inner.positional("id", { type: "string", demandOption: true, describe: "待审条目 id" }),
        handler: async (argv) => {
          const ok = await rejectPending(argv.id as string)
          if (!ok) {
            console.error(`丢弃失败：未找到待审条目 ${argv.id}`)
            process.exitCode = 1
            return
          }
          console.log(`已丢弃：${argv.id}`)
        },
      })
      .demandCommand(),
  async handler() {},
})