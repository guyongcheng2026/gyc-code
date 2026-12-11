// gyc remote：远程工作区登记与管理（G4），配合 gyc attach 使用。
import { EOL, homedir } from "os"
import { join } from "path"
import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { createRemoteEnv } from "@/remote-env"

export const RemoteCommand = effectCmd({
  command: "remote <action> [name] [url]",
  describe: "远程工作区：add <name> <url> / list / remove <name> / setup <name>",
  builder: (yargs) =>
    yargs
      .positional("action", {
        describe: "add | list | remove | setup",
        type: "string",
        demandOption: true,
      })
      .positional("name", { describe: "工作区名称", type: "string" })
      .positional("url", { describe: "工作区 URL（add 时必填）", type: "string" })
      .option("note", { describe: "备注", type: "string" }),
  handler: Effect.fn("Cli.remote")(function* (raw) {
    const args = raw as { action?: string; name?: string; url?: string; note?: string }
    const root = process.env.GYC_HOME ?? join(homedir(), ".gyc")
    const env = createRemoteEnv(root)
    const out = (text: string) => process.stdout.write(text + EOL)
    const fail = (text: string) => {
      process.stderr.write(text + EOL)
      process.exitCode = 1
    }
    const action = String(args.action ?? "").trim()

    if (action === "list") {
      const items = env.list()
      if (items.length === 0) {
        out("（尚未登记远程工作区，使用 gyc remote add <name> <url> 登记）")
        return
      }
      for (const item of items) {
        out(`${item.name}\t${item.url}${item.note ? `\t# ${item.note}` : ""}`)
      }
      return
    }

    if (action === "add") {
      const name = String(args.name ?? "").trim()
      const url = String(args.url ?? "").trim()
      if (!name || !url) {
        fail("用法：gyc remote add <name> <url> [--note <备注>]")
        return
      }
      const result = env.add({ name, url, ...(args.note ? { note: String(args.note) } : {}) })
      if (!result.ok) {
        fail(result.message)
        return
      }
      out(result.message)
      return
    }

    if (action === "remove") {
      const name = String(args.name ?? "").trim()
      if (!name) {
        fail("用法：gyc remote remove <name>")
        return
      }
      out(env.remove(name) ? `已移除 ${name}` : `未找到远程工作区：${name}`)
      return
    }

    if (action === "setup") {
      const name = String(args.name ?? "").trim()
      if (!name) {
        fail("用法：gyc remote setup <name>")
        return
      }
      const result = env.terminalSetup(name)
      if (!result.ok) {
        fail(result.message)
        return
      }
      out(result.snippet ?? "")
      return
    }

    fail("用法：gyc remote <add|list|remove|setup> [name] [url]")
  }),
})
