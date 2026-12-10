// gyc clear：清屏。
import { effectCmd } from "../effect-cmd"
import { Effect } from "effect"

export const ClearCommand = effectCmd({
  command: "clear",
  describe: "清屏",
  handler: Effect.fn("Cli.clear")(function* () {
    process.stdout.write("\x1B[2J\x1B[H")
  }),
})
