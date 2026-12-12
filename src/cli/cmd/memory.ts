import { cmd } from "./cmd"
import { readMemories, writeMemoryFile, syncMemories, MEMORY_INJECTION_BUDGET } from "@/memory/memory-bridge"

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
      .demandCommand(),
  async handler() {},
})