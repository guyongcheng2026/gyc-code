// gyc share：分享会话（生成可访问的会话链接）。
import { effectCmd, fail } from "../effect-cmd"
import { Effect } from "effect"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"

export const ShareCommand = effectCmd({
  command: "share <sessionID>",
  describe: "分享会话，生成会话链接",
  builder: (yargs) =>
    yargs.positional("sessionID", {
      describe: "要分享的会话 ID",
      type: "string",
      demandOption: true,
    }),
  handler: Effect.fn("Cli.share")(function* (args) {
    const svc = yield* Session.Service
    const sessionID = SessionID.make(args.sessionID)
    yield* svc.get(sessionID).pipe(Effect.catchTag("NotFoundError", () => fail(`未找到会话：${args.sessionID}`)))
    const url = `http://localhost:4096/session/${sessionID}`
    yield* svc.setShare({ sessionID, share: { url } })
    process.stdout.write(`会话已分享：${url}\n`)
  }),
})
