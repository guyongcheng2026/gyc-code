// gyc status：显示当前会话与系统运行状态。
import { effectCmd } from "../effect-cmd"
import { Effect } from "effect"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"

export const StatusCommand = effectCmd({
  command: "status",
  describe: "显示当前会话与系统运行状态",
  handler: Effect.fn("Cli.status")(function* () {
    const sessions = yield* Session.Service.use((svc) => svc.list({ roots: true, limit: 20 }))
    const statuses = yield* SessionStatus.Service.use((svc) => svc.list())
    process.stdout.write("会话状态（最近 20 个）：\n")
    process.stdout.write("ID\t标题\t状态\n")
    for (const s of sessions) {
      const st = statuses.get(s.id) ?? { type: "idle" }
      process.stdout.write(`${s.id.slice(0, 8)}\t${s.title}\t${st.type}\n`)
    }
  }),
})
