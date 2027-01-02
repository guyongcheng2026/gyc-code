// gyc cd：中途切换工作目录（对标上游 /cd 能力），后续相对路径与工具解析基于新目录
import { EOL } from "os"
import { stat } from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { logWarn } from "@core/observability/log-error"

export const CdCommand = effectCmd({
  command: "cd <dir>",
  describe: "切换当前工作目录（影响后续相对路径解析）",
  builder: (yargs) =>
    yargs.positional("dir", { describe: "目标目录", type: "string", demandOption: true }),
  handler: Effect.fn("Cli.cd")(function* (raw) {
    const args = raw as { dir?: string }
    const dir = String(args.dir ?? "").trim()
    if (!dir) {
      process.stderr.write("用法：gyc cd <dir>" + EOL)
      process.exitCode = 1
      return
    }
    const target = path.resolve(process.cwd(), dir)
    const info = yield* Effect.promise(() =>
      stat(target).catch((cause) => {
        logWarn("cli.cd", `stat 失败：${target}`, { cause: String(cause) })
        return undefined
      }),
    )
    if (!info || !info.isDirectory()) {
      process.stderr.write(`目录不存在：${target}` + EOL)
      process.exitCode = 1
      return
    }
    // 审查修复：服务化进程（gyc serve）内多会话共享同一进程，
    // 进程级 chdir 会污染其他会话的相对路径解析，必须拒绝。
    if (process.env.GYCCODE_SERVE === "1" || process.env.GYCCODE_SERVER_PASSWORD) {
      process.stderr.write("服务化模式下多会话共享进程，不支持进程级 cd；请使用会话工作区参数。" + EOL)
      process.exitCode = 1
      return
    }
    process.chdir(target)
    process.stdout.write(`已切换到 ${target}` + EOL)
  }),
})
