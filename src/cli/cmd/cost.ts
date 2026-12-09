// gyc cost：查询会话成本明细（JSON 输出），等价 gyc stats 的成本口径。
import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { InstanceRef } from "@/effect/instance-ref"
import { aggregateSessionStats } from "./stats"

export const CostCommand = effectCmd({
  command: "cost",
  describe: "查询会话成本明细（JSON 输出）",
  builder: (yargs) =>
    yargs
      .option("days", {
        describe: "显示最近 N 天的统计（默认：全部时间）",
        type: "number",
      })
      .option("project", {
        describe: "按项目筛选（默认：所有项目）",
        type: "string",
      }),
  handler: Effect.fn("Cli.cost")(function* (args) {
    const ctx = yield* InstanceRef
    if (!ctx) return
    const stats = yield* aggregateSessionStats(args.days, args.project, ctx.project)
    process.stdout.write(
      JSON.stringify(
        {
          totalCost: stats.totalCost,
          costPerDay: stats.costPerDay,
          modelUsage: stats.modelUsage,
          unpricedModels: stats.unpricedModels,
          dateRange: stats.dateRange,
          days: stats.days,
        },
        null,
        2,
      ) + "\n",
    )
  }),
})
