// gyc plan：查询或切换当前权限模式（default / acceptEdits / bypassPermissions / plan / dontAsk）。
import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { Permission } from "@/permission"
import type { PermissionMode } from "@/permission/modes"

export const PlanCommand = effectCmd({
  command: "plan [mode]",
  describe: "查询或切换当前权限模式",
  builder: (yargs) =>
    yargs.positional("mode", {
      type: "string",
      describe: "目标权限模式：default | acceptEdits | bypassPermissions | plan | dontAsk",
    }),
  handler: Effect.fn("Cli.plan")(function* (args) {
    const svc = yield* Permission.Service
    const current = yield* svc.mode()
    if (!args.mode) {
      process.stdout.write(`当前权限模式：${current}\n`)
      return
    }
    const mode = args.mode as PermissionMode
    yield* svc.setMode(mode)
    process.stdout.write(`已切换权限模式：${mode}\n`)
  }),
})
