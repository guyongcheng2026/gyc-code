// gyc undo：基于 file-backup 备份链撤销文件改动（可多级，与 gyc redo 配对）
import { EOL } from "os"
import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { undoFile } from "@/history/undo"

export const UndoCommand = effectCmd({
  command: "undo <file>",
  describe: "撤销文件最近一次改动（备份链逐级回退，可用 --steps 多级）",
  builder: (yargs) =>
    yargs
      .positional("file", { describe: "目标文件路径", type: "string", demandOption: true })
      .option("steps", { describe: "撤销步数（默认 1）", type: "number", default: 1 }),
  handler: Effect.fn("Cli.undo")(function* (raw) {
    const args = raw as { file?: string; steps?: number }
    const file = String(args.file ?? "").trim()
    if (!file) {
      process.stderr.write("用法：gyc undo <file> [--steps N]" + EOL)
      process.exitCode = 1
      return
    }
    const result = yield* Effect.promise(() =>
      undoFile(file, { steps: Math.max(1, Math.floor(Number(args.steps ?? 1))) }),
    )
    if (!result.ok) {
      process.stderr.write(result.message + EOL)
      process.exitCode = 1
      return
    }
    process.stdout.write(result.message + EOL)
  }),
})
