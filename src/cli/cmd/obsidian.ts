// gyc obsidian：与 Obsidian vault 贯通——把 gyccode 的分层记忆导出为 vault 内的
// 专有知识库笔记（永不失忆），后续双向同步（vault → memory）在此命令族上扩展。
//
//   gyc obsidian link <vault>    登记 vault 根目录（写入 Global data 下 obsidian.json）
//   gyc obsidian export          将画像 + 项目记忆导出为 vault 笔记（幂等覆盖）
import { EOL, homedir } from "os"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { Global } from "@gyccode/core/global"
import { effectCmd } from "../effect-cmd"

const configPath = () => path.join(Global.Path.data, "obsidian.json")
const memoryHome = () => path.join(homedir(), ".gyc", "memory")

const readVault = async (): Promise<string | undefined> => {
  try {
    const raw = JSON.parse(await fs.readFile(configPath(), "utf8")) as { vault?: string }
    return raw.vault
  } catch {
    return undefined
  }
}

/** 把记忆文件正文压成一份 Obsidian 笔记（带 frontmatter，便于 vault 检索与反链）。 */
const memoryToNote = (memories: string): string =>
  [
    "---",
    "title: gyccode 知识库",
    "source: gyccode",
    `updated: ${new Date().toISOString()}`,
    "tags: [gyccode, knowledge]",
    "---",
    "",
    "# gyccode 知识库（自动导出）",
    "",
    "> 本笔记由 gyccode 自动生成与覆盖，请勿手工编辑；修改请回到 gyccode 记忆层。",
    "",
    memories.trim(),
  ].join("\n")

async function run(args: { action?: string; vault?: string }): Promise<void> {
  const action = String(args.action ?? "").trim()

  if (action === "link") {
    const vault = String(args.vault ?? "").trim()
    if (!vault) {
      process.stderr.write("用法：gyc obsidian link <vault 根目录>" + EOL)
      process.exitCode = 1
      return
    }
    const resolved = path.resolve(vault)
    try {
      const stat = await fs.stat(resolved)
      if (!stat.isDirectory()) {
        process.stderr.write(`不是目录：${resolved}` + EOL)
        process.exitCode = 1
        return
      }
    } catch {
      process.stderr.write(`目录不存在：${resolved}` + EOL)
      process.exitCode = 1
      return
    }
    await fs.mkdir(path.dirname(configPath()), { recursive: true })
    await fs.writeFile(configPath(), JSON.stringify({ vault: resolved }, null, 2), "utf8")
    process.stdout.write(`已登记 Obsidian vault：${resolved}` + EOL)
    return
  }

  if (action === "export") {
    const vault = await readVault()
    if (!vault) {
      process.stderr.write("尚未登记 vault，请先执行：gyc obsidian link <vault 根目录>" + EOL)
      process.exitCode = 1
      return
    }
    const owner = await fs
      .readFile(path.join(memoryHome(), "USER.md"), "utf8")
      .catch(() => "(暂无画像)")
    const memories = await fs
      .readFile(path.join(memoryHome(), "memory", "gyc-code", "gyccode_memory.md"), "utf8")
      .catch(() => "(暂无项目记忆)")
    const noteDir = path.join(vault, "gyccode")
    await fs.mkdir(noteDir, { recursive: true })
    const file = path.join(noteDir, "gyccode-知识库.md")
    await fs.writeFile(
      file,
      memoryToNote(`## 用户画像${EOL}${EOL}${owner.trim()}${EOL}${EOL}## 项目记忆${EOL}${EOL}${memories.trim()}`),
      "utf8",
    )
    process.stdout.write(`已导出知识库笔记：${file}` + EOL)
    return
  }

  process.stderr.write("用法：gyc obsidian <link|export> ..." + EOL)
  process.exitCode = 1
}

export const ObsidianCommand = effectCmd({
  command: "obsidian <action> [vault]",
  describe: "Obsidian 贯通：obsidian link <vault> 登记 | obsidian export 导出记忆笔记",
  builder: (yargs) =>
    yargs
      .positional("action", { describe: "link 或 export", type: "string", demandOption: true })
      .positional("vault", { describe: "vault 根目录（link 时必填）", type: "string" }),

  handler: Effect.fn("Cli.obsidian")(function* (raw) {
    const args = raw as { action?: string; vault?: string }
    yield* Effect.promise(() => run(args))
  }),
})
