// gyc resume：恢复会话，以指定会话为父会话创建新会话并继续对话。
import { effectCmd, fail } from "../effect-cmd"
import { Effect } from "effect"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"

export const ResumeCommand = effectCmd({
  command: "resume <sessionID>",
  describe: "以指定会话为父会话恢复对话（创建新会话）",
  builder: (yargs) =>
    yargs
      .positional("sessionID", {
        describe: "要恢复的父会话 ID",
        type: "string",
        demandOption: true,
      })
      .option("title", {
        type: "string",
        describe: "新会话标题",
      }),
  handler: Effect.fn("Cli.resume")(function* (args) {
    const svc = yield* Session.Service
    const parentID = SessionID.make(args.sessionID)
    const info = yield* svc.get(parentID).pipe(Effect.catchTag("NotFoundError", () => fail(`未找到会话：${args.sessionID}`)))
    const created = yield* svc.create({
      parentID,
      title: args.title ?? `续：${info.title}`,
      agent: info.agent,
      model: info.model,
    })
    process.stdout.write(`已恢复会话：${created.id}（父会话：${parentID.slice(0, 8)}）\n`)
  }),
})
