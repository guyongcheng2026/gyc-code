// gyc help：列出所有可用命令。
import { effectCmd } from "../effect-cmd"
import { Effect } from "effect"
import { COMMAND_KEYS } from "@/command-registry"

export const HelpCommand = effectCmd({
  command: "help",
  describe: "列出所有可用命令",
  handler: Effect.fn("Cli.help")(function* () {
    const keys = COMMAND_KEYS
    process.stdout.write("可用命令：\n  " + keys.join("\n  ") + "\n")
  }),
})
