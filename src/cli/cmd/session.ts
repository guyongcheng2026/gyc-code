import type { Argv } from "yargs"
import { Effect } from "effect"
import { cmd } from "./cmd"
import { effectCmd, fail } from "../effect-cmd"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { UI } from "../ui"
import { Locale } from "@/util/locale"
import { Flag } from "@gyccode/core/flag/flag"
import { Filesystem } from "@/util/filesystem"
import { Process } from "@/util/process"
import { NotFoundError } from "@/storage/storage"
import { EOL } from "os"
import path from "path"
import { which } from "@gyccode/core/util/which"
import { Database } from "@gyccode/core/database/database"
import { dedupeByContent } from "@gyccode/core/session/dedupe"

function pagerCmd(): string[] {
  const lessOptions = ["-R", "-S"]
  if (process.platform !== "win32") {
    return ["less", ...lessOptions]
  }

  // user could have less installed via other options
  const lessOnPath = which("less")
  if (lessOnPath) {
    if (Filesystem.stat(lessOnPath)?.size) return [lessOnPath, ...lessOptions]
  }

  if (Flag.GYCCODE_GIT_BASH_PATH) {
    const less = path.join(Flag.GYCCODE_GIT_BASH_PATH, "..", "..", "usr", "bin", "less.exe")
    if (Filesystem.stat(less)?.size) return [less, ...lessOptions]
  }

  const git = which("git")
  if (git) {
    const less = path.join(git, "..", "..", "usr", "bin", "less.exe")
    if (Filesystem.stat(less)?.size) return [less, ...lessOptions]
  }

  // Fall back to Windows built-in more (via cmd.exe)
  return ["cmd", "/c", "more"]
}

export const SessionCommand = cmd({
  command: "session",
  describe: "管理会话",
  builder: (yargs: Argv) =>
    yargs.command(SessionListCommand).command(SessionDeleteCommand).command(SessionTagCommand).demandCommand(),
  async handler() {},
})

export const SessionDeleteCommand = effectCmd({
  command: "delete <sessionID>",
  describe: "删除会话",
  builder: (yargs) =>
    yargs.positional("sessionID", {
      describe: "要删除的会话 ID",
      type: "string",
      demandOption: true,
    }),
  handler: Effect.fn("Cli.session.delete")(function* (args) {
    const svc = yield* Session.Service
    const sessionID = SessionID.make(args.sessionID)
    yield* svc
      .remove(sessionID)
      .pipe(Effect.catchIf(NotFoundError.isInstance, () => fail(`未找到会话：${args.sessionID}`)))
    UI.println(UI.Style.TEXT_SUCCESS_BOLD + `已删除会话 ${args.sessionID}` + UI.Style.TEXT_NORMAL)
  }),
})

export const SessionTagCommand = effectCmd({
  command: "tag <sessionID> <tag>",
  describe: "为会话添加标签（存入会话元数据，支持会话分组与检索）",
  builder: (yargs) =>
    yargs
      .positional("sessionID", {
        describe: "要加标签的会话 ID",
        type: "string",
        demandOption: true,
      })
      .positional("tag", {
        describe: "标签名称（如 important、archive、review）",
        type: "string",
        demandOption: true,
      }),
  handler: Effect.fn("Cli.session.tag")(function* (args) {
    const svc = yield* Session.Service
    const sessionID = SessionID.make(args.sessionID)
    const info = yield* svc.get(sessionID).pipe(
      Effect.catchTag("NotFoundError", () => fail(`未找到会话：${args.sessionID}`)),
    )
    const metadata = (info.metadata ?? {}) as Record<string, unknown>
    const tags: string[] = Array.isArray(metadata.tags) ? [...metadata.tags] : []
    if (!tags.includes(args.tag)) tags.push(args.tag)
    yield* svc.setMetadata({ sessionID, metadata: { ...metadata, tags } })
    UI.println(UI.Style.TEXT_SUCCESS_BOLD + `已为会话 ${args.sessionID} 添加标签：${args.tag}` + UI.Style.TEXT_NORMAL)
  }),
})

export const SessionListCommand = effectCmd({
  command: "list",
  describe: "列出会话",
  builder: (yargs) =>
    yargs
      .option("max-count", {
        alias: "n",
        describe: "限制为最近 N 个会话",
        type: "number",
      })
      .option("format", {
        describe: "输出格式",
        type: "string",
        choices: ["table", "json"],
        default: "table",
      }),
  handler: Effect.fn("Cli.session.list")(function* (args) {
    const { db } = yield* Database.Service
    const sessions = yield* Session.Service.use((svc) => svc.list({ roots: true, limit: args.maxCount }))
    const deduped = yield* dedupeByContent(db, sessions, (s) => s.time.updated)

    if (deduped.length === 0) return

    const output = args.format === "json" ? formatSessionJSON(deduped) : formatSessionTable(deduped)

    const shouldPaginate = process.stdout.isTTY && !args.maxCount && args.format === "table"

    if (shouldPaginate) {
      yield* Effect.promise(async () => {
        const proc = Process.spawn(pagerCmd(), {
          stdin: "pipe",
          stdout: "inherit",
          stderr: "inherit",
        })

        if (!proc.stdin) {
          console.log(output)
          return
        }

        proc.stdin.write(output)
        proc.stdin.end()
        await proc.exited
      })
    } else {
      console.log(output)
    }
  }),
})

function formatSessionTable(sessions: Session.Info[]): string {
  const lines: string[] = []

  const maxIdWidth = Math.max(20, ...sessions.map((s) => s.id.length))
  const maxTitleWidth = Math.max(25, ...sessions.map((s) => s.title.length))

  const header = `会话 ID${" ".repeat(maxIdWidth - 10)}  标题${" ".repeat(maxTitleWidth - 5)}  更新时间`
  lines.push(header)
  lines.push("─".repeat(header.length))
  for (const session of sessions) {
    const truncatedTitle = Locale.truncate(session.title, maxTitleWidth)
    const timeStr = Locale.todayTimeOrDateTime(session.time.updated)
    const line = `${session.id.padEnd(maxIdWidth)}  ${truncatedTitle.padEnd(maxTitleWidth)}  ${timeStr}`
    lines.push(line)
  }

  return lines.join(EOL)
}

function formatSessionJSON(sessions: Session.Info[]): string {
  const jsonData = sessions.map((session) => ({
    id: session.id,
    title: session.title,
    updated: session.time.updated,
    created: session.time.created,
    projectId: session.projectID,
    directory: session.directory,
  }))
  return JSON.stringify(jsonData, null, 2)
}
