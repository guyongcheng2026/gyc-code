// gyc worktree：管理 Git 工作树（JSON 输出）。
import { Effect } from "effect"
import { effectCmd, fail } from "../effect-cmd"
import { InstanceRef } from "@/effect/instance-ref"
import { Worktree } from "@/worktree"

export const WorktreeCommand = effectCmd({
  command: "worktree",
  describe: "管理 Git 工作树",
  builder: (yargs) =>
    yargs
      .command("list", "列出所有工作树", () => {}, () => {})
      .command("create <name>", "创建新工作树", (y) => y.positional("name", { type: "string" }), () => {})
      .command("remove <directory>", "移除指定工作树", (y) => y.positional("directory", { type: "string" }), () => {}),
  handler: Effect.fn("Cli.worktree")(function* (args) {
    const ctx = yield* InstanceRef
    if (!ctx) return
    const worktree = yield* Worktree.Service
    const subcmd = args._ as string[]
    if (subcmd.length === 0 || subcmd[0] === "list") {
      const items = yield* worktree
        .list()
        .pipe(
          Effect.catch((error) =>
            fail(`工作树列表获取失败：${error instanceof Error ? error.message : String(error)}`),
          ),
        )
      process.stdout.write(
        JSON.stringify(
          items.map((item) => ({ name: item.name, directory: item.directory, branch: item.branch })),
          null,
          2,
        ) + "\n",
      )
      return
    }
    if (subcmd[0] === "create") {
      const name = subcmd[1]
      if (!name) {
        yield* fail("缺少工作树名称，用法：gyc worktree create <name>")
        return
      }
      const info: { name: string; directory: string; branch?: string } = yield* worktree
        .create({ name })
        .pipe(
          Effect.catch((error) =>
            fail(`工作树创建失败：${error instanceof Error ? error.message : String(error)}`),
          ),
        )
      process.stdout.write(
        JSON.stringify({ name: info.name, directory: info.directory, branch: info.branch }, null, 2) + "\n",
      )
      return
    }
    if (subcmd[0] === "remove") {
      const directory = subcmd[1]
      if (!directory) {
        yield* fail("缺少工作树目录，用法：gyc worktree remove <directory>")
        return
      }
      const ok: boolean = yield* worktree
        .remove({ directory })
        .pipe(
          Effect.catch((error) =>
            fail(`工作树移除失败：${error instanceof Error ? error.message : String(error)}`),
          ),
        )
      process.stdout.write(JSON.stringify({ ok, directory }) + "\n")
      return
    }
    yield* fail("未知子命令，支持：list / create <name> / remove <directory>")
  }),
})
