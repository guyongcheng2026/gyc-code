// gyc rewind：将会话回滚到指定消息，丢弃该消息之后的内容。
import { effectCmd, fail } from "../effect-cmd"
import { Effect } from "effect"
import { SessionRevert } from "@/session/revert"
import { SessionID, MessageID } from "@/session/schema"

export const RewindCommand = effectCmd({
  command: "rewind <sessionID> <messageID>",
  describe: "将会话回滚到指定消息",
  builder: (yargs) =>
    yargs
      .positional("sessionID", {
        describe: "目标会话 ID",
        type: "string",
        demandOption: true,
      })
      .positional("messageID", {
        describe: "回滚到的消息 ID",
        type: "string",
        demandOption: true,
      }),
  handler: Effect.fn("Cli.rewind")(function* (args) {
    const svc = yield* SessionRevert.Service
    yield* svc
      .revert({ sessionID: SessionID.make(args.sessionID), messageID: MessageID.make(args.messageID) })
      .pipe(Effect.catchTag("SessionBusyError", () => fail(`会话繁忙，无法回滚：${args.sessionID}`)))
    process.stdout.write(`会话 ${args.sessionID.slice(0, 8)} 已回滚到消息 ${args.messageID.slice(0, 8)}\n`)
  }),
})
