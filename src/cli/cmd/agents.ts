// gyc agents：列出代理。
import { effectCmd } from "../effect-cmd"
import { Effect } from "effect"
import { Agent } from "@/agent/agent"

export const AgentsCommand = effectCmd({
  command: "agents",
  describe: "列出代理",
  handler: Effect.fn("Cli.agents")(function* () {
    const agents = yield* Agent.Service.use((svc) => svc.list())
    if (agents.length === 0) {
      process.stdout.write("暂无代理。\n")
      return
    }
    process.stdout.write("代理列表：\n")
    for (const a of agents) {
      process.stdout.write(`  ${a.name}\n`)
    }
  }),
})
