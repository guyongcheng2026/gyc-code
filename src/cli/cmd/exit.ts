// gyc exit：退出 gyc CLI。
import { effectCmd } from "../effect-cmd"
import { Effect } from "effect"

export const ExitCommand = effectCmd({
  command: "exit",
  describe: "退出 gyc",
  handler: Effect.fn("Cli.exit")(function* () {
    process.exit(0)
  }),
})
