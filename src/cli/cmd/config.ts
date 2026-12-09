// gyc config：查询当前运行时配置（JSON 输出）。
import { effectCmd } from "../effect-cmd"
import { Effect } from "effect"
import { Config } from "@/config/config"

export const ConfigCommand = effectCmd({
  command: "config",
  describe: "查询当前运行时配置",
  handler: Effect.fn("Cli.config")(function* () {
    const cfg = yield* Config.Service.use((svc) => svc.get())
    process.stdout.write(JSON.stringify(cfg, null, 2) + "\n")
  }),
})
