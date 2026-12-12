// gyc msg：跨会话消息（把 session-bus 真正接入用户可执行链路）。
//
//   gyc msg agents                 列出总线上的会话
//   gyc msg send <to> <content>    向目标会话收件箱发一条消息
//   gyc msg inbox <agent>          读取某会话收件箱（含未读标记）
import { EOL } from "os"
import { Effect } from "effect"
import { Global } from "@gyccode/core/global"
import { createSessionBus } from "@/session-bus/message-bus"
import { effectCmd } from "../effect-cmd"

export const MsgCommand = effectCmd({
  command: "msg <action> [target] [content..]",
  describe: "跨会话消息：msg agents | msg send <to> <content> | msg inbox <agent>",
  builder: (yargs) =>
    yargs
      .positional("action", { describe: "agents / send / inbox", type: "string", demandOption: true })
      .positional("target", { describe: "目标会话或收件箱所属会话", type: "string" })
      .option("from", { describe: "发送方标识（默认 cli）", type: "string", default: "cli" })
      .option("json", { describe: "以 JSON 输出", type: "boolean", default: false })
      .option("keep-unread", { describe: "读取收件箱时不标记已读", type: "boolean", default: false }),

  handler: Effect.fn("Cli.msg")(function* (raw) {
    const args = raw as {
      action?: string
      target?: string
      content?: unknown
      from?: string
      json?: boolean
      keepUnread?: boolean
    }
    const action = String(args.action ?? "").trim()
    const bus = createSessionBus(Global.Path.data)

    if (action === "agents") {
      const agents = bus.listAgents()
      if (args.json) {
        process.stdout.write(JSON.stringify(agents) + EOL)
      } else if (agents.length === 0) {
        process.stdout.write("总线上暂无会话。" + EOL)
      } else {
        for (const agent of agents) process.stdout.write(agent + EOL)
      }
      return
    }

    if (action === "send") {
      const to = String(args.target ?? "").trim()
      const content = Array.isArray(args.content) ? args.content.join(" ") : String(args.content ?? "").trim()
      if (!to || !content) {
        process.stderr.write("用法：gyc msg send <to> <content>" + EOL)
        process.exitCode = 1
        return
      }
      const message = bus.send({ from: String(args.from ?? "cli"), to, content })
      process.stdout.write(`已发送 ${message.id} → ${to}` + EOL)
      return
    }

    if (action === "inbox") {
      const agent = String(args.target ?? "").trim()
      if (!agent) {
        process.stderr.write("用法：gyc msg inbox <agent>" + EOL)
        process.exitCode = 1
        return
      }
      const messages = bus.inbox(agent)
      // 读取即标记已读（--keep-unread 保留未读态），否则 readAt 永不落地、未读标记永真
      const unreadIds = messages.filter((item) => item.readAt === undefined).map((item) => item.id)
      if (unreadIds.length > 0 && args.keepUnread !== true) {
        try {
          bus.markRead(agent, unreadIds)
        } catch {
          // 标记失败不影响展示
        }
      }
      if (args.json) {
        process.stdout.write(JSON.stringify(messages) + EOL)
        return
      }
      if (messages.length === 0) {
        process.stdout.write(`${agent} 的收件箱为空。` + EOL)
        return
      }
      for (const item of messages) {
        process.stdout.write(
          `[${item.readAt ? "已读" : "未读"}] ${new Date(item.createdAt).toISOString()} ${item.from}：${item.content}` + EOL,
        )
      }
      return
    }

    process.stderr.write("用法：gyc msg <agents|send|inbox> ..." + EOL)
    process.exitCode = 1
  }),
})
