// gyc compact：手动触发指定会话的上下文压缩。
import { effectCmd } from "../effect-cmd"
import { Effect } from "effect"
import { SessionCompaction } from "@/session/compaction"
import { SessionID } from "@/session/schema"

export const CompactCommand = effectCmd({
  command: "compact <sessionID>",
  describe: "手动触发会话上下文压缩",
  builder: (yargs) =>
    yargs.positional("sessionID", {
      describe: "目标会话 ID",
      type: "string",
      demandOption: true,
    }),
  handler: Effect.fn("Cli.compact")(function* (args) {
    const sessionID = SessionID.make(args.sessionID)
    yield* SessionCompaction.Service.use((svc) => svc.prune({ sessionID }))
    process.stdout.write(`会话 ${sessionID.slice(0, 8)} 已触发压缩。\n`)
  }),
})
