// gyc usage：查询会话成本与用量（机器可读 JSON，等价 gyc stats 的数据口径）。
// 复用 stats.ts 的 aggregateSessionStats，仅做输出格式转换，不重复聚合逻辑。
import { EOL } from "os"
import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { InstanceRef } from "@/effect/instance-ref"
import { aggregateSessionStats } from "./stats"

export const UsageCommand = effectCmd({
  command: "usage",
  describe: "查询会话成本与用量（JSON 输出）",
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
  handler: Effect.fn("Cli.usage")(function* (args) {
    const ctx = yield* InstanceRef
    if (!ctx) return
    const stats = yield* aggregateSessionStats(args.days, args.project, ctx.project)
    process.stdout.write(
      JSON.stringify(
        {
          sessions: stats.totalSessions,
          messages: stats.totalMessages,
          totalCost: stats.totalCost,
          costPerDay: stats.costPerDay,
          totalTokens: stats.totalTokens,
          modelUsage: stats.modelUsage,
          toolUsage: stats.toolUsage,
          dateRange: stats.dateRange,
          days: stats.days,
        },
        null,
        2,
      ) + EOL,
    )
  }),
})
