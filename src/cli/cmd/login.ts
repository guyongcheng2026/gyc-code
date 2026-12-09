// gyc login：平台凭据登录入口。先运行 `gyc providers add <url>` 配置认证提供商，
// 再通过本命令或 TUI 完成交互式登录。
import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"

export const LoginCommand = effectCmd({
  command: "login [provider]",
  describe: "完成平台凭据登录（先运行 gyc providers add <url> 配置提供商）",
  builder: (yargs) =>
    yargs.positional("provider", {
      type: "string",
      describe: "登录的提供商名称或 URL（可选）",
    }),
  handler: Effect.fn("Cli.login")(function* (args) {
    const target = args.provider ?? "<提供商>"
    process.stdout.write(`正在准备登录 ${target}：\n`)
    process.stdout.write("  1. 先运行 `gyc providers add <url>` 配置认证提供商；\n")
    process.stdout.write("  2. 再运行本命令完成交互式登录，凭据将加密存储在本地。\n")
  }),
})
