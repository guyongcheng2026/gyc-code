// gyc redo：撤销之后在备份链内前进（与 gyc undo 配对）
import { EOL } from "os"
import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { redoFile } from "@/history/undo"

export const RedoCommand = effectCmd({
  command: "redo <file>",
  describe: "重做已撤销的文件改动（备份链逐级前进，可用 --steps 多级）",
  builder: (yargs) =>
    yargs
      .positional("file", { describe: "目标文件路径", type: "string", demandOption: true })
      .option("steps", { describe: "重做步数（默认 1）", type: "number", default: 1 }),
  handler: Effect.fn("Cli.redo")(function* (raw) {
    const args = raw as { file?: string; steps?: number }
    const file = String(args.file ?? "").trim()
    if (!file) {
      process.stderr.write("用法：gyc redo <file> [--steps N]" + EOL)
      process.exitCode = 1
      return
    }
    const result = yield* Effect.promise(() =>
      redoFile(file, { steps: Math.max(1, Math.floor(Number(args.steps ?? 1))) }),
    )
    if (!result.ok) {
      process.stderr.write(result.message + EOL)
      process.exitCode = 1
      return
    }
    process.stdout.write(result.message + EOL)
  }),
})
