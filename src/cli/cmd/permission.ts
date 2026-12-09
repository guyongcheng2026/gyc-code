// gyc permission：管理按工具+路径的持久化权限规则目录（C1 细粒度权限规则）。
// 规则落库后参与 ask() 裁决，优先级高于临时 ruleset，支持跨会话复用。
import { effectCmd } from "../effect-cmd"
import { Effect } from "effect"
import { Permission } from "@/permission"
import { ID as PermissionSavedID } from "@gyccode/core/permission/saved"

export const PermissionCommand = effectCmd({
  command: "permission [subcommand]",
  describe: "管理持久化权限规则（按工具+路径）",
  builder: (yargs) =>
    yargs
      .positional("subcommand", {
        type: "string",
        choices: ["list", "add", "remove"],
        describe: "list | add | remove",
      })
      .option("action", {
        type: "string",
        choices: ["allow", "deny", "ask"],
        describe: "允许/拒绝/询问（用于 add）",
      })
      .option("permission", {
        type: "string",
        describe: "工具名（如 edit/write/bash），缺省匹配所有工具",
      })
      .option("resource", {
        type: "string",
        array: true,
        describe: "资源路径模式（如 src/secret/**，可多个，用于 add）",
      })
      .option("id", {
        type: "string",
        describe: "规则 id（用于 remove）",
      }),
  handler: Effect.fn("Cli.permission")(function* (args) {
    const svc = yield* Permission.Service
    const subcommand = args.subcommand as string | undefined
    if (subcommand === "list") {
      const rules = yield* svc.listRules()
      if (rules.length === 0) {
        process.stdout.write("暂无持久化权限规则。\n")
        return
      }
      process.stdout.write("ID\t工具名\t动作\t资源路径\n")
      for (const r of rules) {
        process.stdout.write(`${r.id}\t${r.permission ?? "*"}\t${r.action}\t${r.resource}\n`)
      }
      return
    }
    if (subcommand === "add") {
      if (!args.action || !args.resource) {
        process.stdout.write("用法：gyc permission add --action allow --resource <路径> [--permission <工具>]\n")
        return
      }
      yield* svc.addRule({
        action: args.action as "allow" | "deny" | "ask",
        resources: args.resource as string[],
        permission: args.permission as string | undefined,
      })
      process.stdout.write(
        `权限规则已新增：${args.action} ${(args.permission ?? "*")} ${(args.resource as string[]).join(" ")}\n`,
      )
      return
    }
    if (subcommand === "remove") {
      if (!args.id) {
        process.stdout.write("用法：gyc permission remove --id <id>\n")
        return
      }
      yield* svc.removeRule(PermissionSavedID.make(args.id as string))
      process.stdout.write(`权限规则已移除：${args.id}\n`)
      return
    }
    process.stdout.write("用法：gyc permission list | add --action allow --resource <路径> [--permission <工具>] | remove --id <id>\n")
  }),
})
