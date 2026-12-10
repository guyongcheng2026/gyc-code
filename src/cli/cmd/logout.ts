// gyc logout：清除平台凭据（凭据加密保存在本地 SQLite，暂无一键清除命令）。
import { effectCmd } from "../effect-cmd"
import { Effect } from "effect"

export const LogoutCommand = effectCmd({
  command: "logout",
  describe: "清除平台凭据",
  handler: Effect.fn("Cli.logout")(function* () {
    process.stdout.write("凭据加密保存在本地 SQLite（credential 表）。\n")
    process.stdout.write("如需清除，请手动删除本地凭据数据库文件，或联系管理员。\n")
  }),
})
