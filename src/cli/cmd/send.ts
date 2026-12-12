// gyc send：经消息网关向外部平台投递文本（脚本、Cron、TUI 共用的出口命令）
import { EOL } from "os"
import { Effect } from "effect"
import { effectCmd, fail } from "../effect-cmd"
import type { GatewaySendResult } from "@/gateway/adapter"
import { GatewayError } from "@/gateway/errors"
import { resolveWeixinConfig, WeixinAdapter, type WeixinConfig } from "@/gateway/weixin"

interface SendArgs {
  message?: string
  to?: string
  json?: boolean
}

/** 目标格式：`weixin`＝home 频道；`weixin:<chatId>`＝指定会话。 */
function parseTarget(raw: string | undefined): { platform: string; chatId?: string } {
  const value = raw?.trim() || "weixin"
  const separator = value.indexOf(":")
  if (separator < 0) return { platform: value }
  return { platform: value.slice(0, separator), chatId: value.slice(separator + 1) }
}

async function readStdin(): Promise<string> {
  // TTY（交互终端无管道输入）时立即返回空：for-await 会挂起等待 EOF，
  // 终端直接执行 `gyc send "文本"` 将永久卡死（2026-08-27 审查修复）
  if (process.stdin.isTTY) return ""
  try {
    const chunks: string[] = []
    for await (const chunk of process.stdin as unknown as AsyncIterable<Buffer>)
      chunks.push(String(chunk))
    return chunks.join("")
  } catch (cause) {
    throw new Error(`读取标准输入失败: ${String(cause)}`)
  }
}

async function deliver(platform: string, chatId: string, text: string): Promise<GatewaySendResult> {
  if (platform !== "weixin") return { ok: false, error: `暂不支持平台 ${platform}（当前已实现 weixin）`, kind: "unknown" }
  try {
    const config = resolveWeixinConfig()
    const adapter = new WeixinAdapter()
    await adapter.connect()
    return await adapter.sendText(chatId, text)
  } catch (cause) {
    if (cause instanceof GatewayError) return { ok: false, error: cause.message, kind: cause.kind }
    return { ok: false, error: String(cause), kind: "unknown" as const }
  }
}

export const SendCommand = effectCmd({
  command: "send [message]",
  describe: "通过 gyc 网关发送文本消息（平台：weixin）",
  instance: false,
  builder: (yargs) =>
    yargs
      .positional("message", {
        describe: "消息文本；省略则从标准输入读取",
        type: "string",
      })
      .option("to", {
        describe: '投递目标："weixin"（主频道）或 "weixin:<chat_id>"',
        type: "string",
      })
      .option("json", {
        describe: "输出机器可读的 JSON 结果",
        type: "boolean",
      }),
  handler: Effect.fn("Cli.send")(function* (args: SendArgs) {
    const piped = yield* Effect.promise(() => readStdin())
    const text = args.message ?? piped
    if (!text.trim()) return yield* fail("消息内容为空：请传入文本或经 stdin 管道输入")

    const target = parseTarget(args.to)
    // 尽早解析配置：缺凭据时给明确指引（否则 GatewayError 会漏到外层被
    // 兜底成 "Unexpected error"，误导排查方向）
    let config: WeixinConfig
    try {
      config = resolveWeixinConfig()
    } catch (cause) {
      return yield* fail(cause instanceof GatewayError ? cause.message : String(cause))
    }
    const chatId = target.chatId ?? config.homeChannel ?? ""
    if (!chatId) return yield* fail("未指定目标会话：请使用 --to weixin:<chat_id> 或配置 GYC_WEIXIN_HOME_CHANNEL")

    const result = yield* Effect.promise(() => deliver(target.platform, chatId, text))
    if (args.json) {
      process.stdout.write(JSON.stringify({ success: result.ok, ...result }, null, 2) + EOL)
    }
    if (!result.ok) return yield* fail(result.error ?? "发送失败")
    if (!args.json) {
      process.stdout.write(`已送达 ${target.platform}:${chatId}` + EOL)
    }
    return undefined
  }),
})
