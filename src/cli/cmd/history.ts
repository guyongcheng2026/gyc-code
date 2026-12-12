// gyc history：跨项目搜索历史消息（对标上游 Ctrl+R 跨项目历史检索）
// 单库 gyccode.db 承载所有项目，直接对 part.data 做 LIKE 检索即可跨项目。
import { EOL } from "os"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@gyccode/core/database/database"
import { parseJsonPayload } from "@gyccode/core/session/json-payload"
import { effectCmd } from "../effect-cmd"

type HistoryRow = {
  session: string
  time: number
  title: string | null
  dir: string | null
  data: string
}

export const HistoryCommand = effectCmd({
  command: "history <query>",
  describe: "跨项目搜索历史消息（匹配文本片段，最近优先）",
  builder: (yargs) =>
    yargs
      .positional("query", { describe: "搜索关键词", type: "string", demandOption: true })
      .option("limit", { describe: "返回条数（默认 20）", type: "number", default: 20 }),
  handler: Effect.fn("Cli.history")(function* (raw) {
    const args = raw as { query?: string; limit?: number }
    const query = String(args.query ?? "").trim()
    if (!query) {
      process.stderr.write("用法：gyc history <query> [--limit N]" + EOL)
      process.exitCode = 1
      return
    }
    const limit = Math.max(1, Math.min(200, Math.floor(Number(args.limit ?? 20))))
    const { db } = yield* Database.Service
    // 审查修复：转义 LIKE 元字符，避免用户输入中的 % / _ 退化为通配符
    const escaped = query.replace(/[\\%_]/g, (ch) => `\\${ch}`)
    const like = `%${escaped}%`
    // 审查修复：限定时间窗（默认近 90 天）缩小全表扫描范围
    const since = Date.now() - 90 * 24 * 60 * 60 * 1000
    const row = (yield* db
      .get<{ payload: string }>(sql`
        SELECT COALESCE(json_group_array(json_object(
          'session', p.session_id, 'time', p.time_created,
          'title', s.title, 'dir', s.directory, 'data', p.data
        )), '[]') AS payload
        FROM (
          SELECT session_id, time_created, data FROM part
          WHERE data LIKE ${like} AND time_created > ${since}
          ORDER BY time_created DESC LIMIT ${limit}
        ) p
        LEFT JOIN session s ON s.id = p.session_id
      `)
      .pipe(Effect.orDie)) as { payload: string } | undefined

    const rows = parseJsonPayload<HistoryRow>(row?.payload)
    if (rows.length === 0) {
      process.stdout.write(`未找到包含 "${query}" 的历史消息` + EOL)
      return
    }
    for (const item of rows) {
      let text = ""
      try {
        const data = JSON.parse(item.data) as { text?: string }
        text = typeof data.text === "string" ? data.text : ""
      } catch {
        // 非文本 part 跳过内容
      }
      const snippet = text.replace(/\s+/g, " ").slice(0, 120)
      const when = new Date(Number(item.time)).toLocaleString()
      process.stdout.write(`${when}  ${item.dir ?? "-"}  ${item.title ?? "(无标题)"}${EOL}  ${snippet}${EOL}`)
    }
  }),
})
