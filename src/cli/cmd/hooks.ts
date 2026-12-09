// gyc hooks：列出当前配置的全部 Hook（事件/匹配器/命令/超时）。
import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { Hook } from "@/hook/service"

export const HooksCommand = effectCmd({
  command: "hooks",
  describe: "列出当前配置的全部 Hook",
  handler: Effect.fn("Cli.hooks")(function* () {
    const svc = yield* Hook.Service
    const hooks = yield* svc.list()
    if (hooks.length === 0) {
      process.stdout.write("暂未配置任何 Hook\n")
      return
    }
    process.stdout.write("事件\t匹配器\t命令\t超时(ms)\n")
    for (const h of hooks) {
      process.stdout.write(`${h.event}\t${h.matcher ?? "-"}\t${h.command}\t${h.timeout ?? 0}\n`)
    }
  }),
})
