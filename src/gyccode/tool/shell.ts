import { Effect, Schema, Stream } from "effect"
import { decodeSubprocessStream } from "@gyccode/core/util/text-encoding"
import os from "os"
import { createWriteStream } from "node:fs"
import { realpath } from "node:fs/promises"
import * as Tool from "./tool"
import path from "path"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { InstanceState } from "@/effect/instance-state"

import { FSUtil } from "@gyccode/core/fs-util"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionCwd } from "../session/session-cwd"
import { Shell } from "@gyccode/core/shell"
import { Runtime } from "@gyccode/core/util/runtime"
import { ShellID } from "./shell/id"

import * as Truncate from "./truncate"
import { sandboxExecPrefix, sandboxStatus } from "./shell/sandbox"
import { Plugin } from "@/plugin"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { ShellPrompt, type Parameters } from "./shell/prompt"
import * as ShellCommand from "./shell/command"
import * as ShellBackground from "./shell/background"
import { BashArity } from "@/permission/arity"
import { Permission } from "@/permission"
import { classifyCommand, decideShellSafety, SecurityClassification } from "./shell/security"
import { recordVerification } from "../verify/evidence"
import { maskSecrets } from "../security/credential-mask"
import { recordAudit } from "../../core/audit/service"

export { Parameters } from "./shell/prompt"

export class ShellBlockedError extends Schema.TaggedErrorClass<ShellBlockedError>()("ShellBlockedError", {
  classification: SecurityClassification,
}) {}

/**
 * P0-3：命中 dangerous 但未显式放行。blocked 级（rm -rf /、fork bomb、mkfs）
 * 无论如何都不放行——它们没有合理的「我确实想这么干」场景；而 dangerous 级
 * （eval、curl|bash、sudo、dd）装依赖时确实会用到，所以按权限模式裁决放行。
 *
 * R-1：这两个类已不再由 shell 工具抛出（拒绝改为结构化 output 回灌），保留定义
 * 仅为兼容外部引用。
 */
export class ShellDangerousError extends Schema.TaggedErrorClass<ShellDangerousError>()("ShellDangerousError", {
  classification: SecurityClassification,
}) {}

/**
 * 把 shell 执行失败整理成模型可读的结构化诊断（不抛 defect）。
 *
 * 此前 `Effect.scoped(...)` 外层是 `Effect.orDie`：spawn 失败、输出流解码异常、
 * 落盘失败等都会升级成进程级 defect，模型既看不到原因、也无法重试。这里对齐
 * `shell/security.ts` 的 `<tool_error>` 文案约定，把失败原因回灌给模型。
 */
export const shellFailureNotice = (input: { command: string; shell: string }, error: unknown) => {
  const reason = error instanceof Error ? error.message : String(error)
  const lines = [
    `<tool_error kind="shell_failed" tool="bash">`,
    `命令未执行成功，本轮没有任何命令输出。原因：${reason}`,
    `命令：${input.command}`,
    `shell：${input.shell}`,
    "常见原因：shell 路径不存在或不可执行、cwd 不存在、环境变量缺失、进程启动即崩溃。",
    "请先确认命令与 shell 路径是否正确后重试；若确属安全策略拦截，模型不可绕过危险命令拦截，blocked 级命令请改写后再试。",
    `</tool_error>`,
  ]
  return lines.join("\n")
}

const MAX_METADATA_LENGTH = 30_000
const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"])
const FILES = new Set([
  ...CWD,
  "rm",
  "cp",
  "mv",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "cat",
  // Leave PowerShell aliases out for now. Common ones like cat/cp/mv/rm/mkdir
  // already hit the entries above, and alias normalization should happen in one
  // place later so we do not risk double-prompting.
  "get-content",
  "set-content",
  "add-content",
  "copy-item",
  "move-item",
  "remove-item",
  "new-item",
  "rename-item",
])
const CMD_FILES = new Set([
  "copy",
  "del",
  "dir",
  "erase",
  "md",
  "mkdir",
  "move",
  "rd",
  "ren",
  "rename",
  "rmdir",
  "type",
])
const FLAGS = new Set(["-destination", "-literalpath", "-path"])
const SWITCHES = new Set(["-confirm", "-debug", "-force", "-nonewline", "-recurse", "-verbose", "-whatif"])

type Part = {
  type: string
  text: string
}

type Scan = {
  dirs: Set<string>
  patterns: Set<string>
  always: Set<string>
}

type Chunk = {
  text: string
  size: number
}

// 权限扫描只需要「命令名 + 参数 token + 命令原文」三样东西，原先却为此加载
// web-tree-sitter 的 wasm AST。实测（4GB 机）Node 下加载该 wasm 会在首个 shell
// 调用后产生 1.2~2.4GB 的堆外瞬时峰值（wasm memory 自身仍只有 32MB，且不进入
// V8 堆；Bun/JSC 无此现象），收益与代价严重不匹配，故改为词法扫描。
// 语义保持保守：无法静态判定的构造（$()、反引号、@() 等）仍由 dynamic() 过滤，
// 此时 pattern 退化为整段原文——更严格，不会放宽既有权限判定。
// Permission scanning only needs the command name, its argument tokens and the raw
// segment text. It used to load web-tree-sitter's wasm AST for that; on Node the
// wasm load costs 1.2-2.4GB of off-heap memory on the first shell call (the wasm
// memory itself stays at 32MB and never enters the V8 heap; Bun/JSC shows no such
// peak), so a lexer replaces it. The lexer keeps the AST's recursive reach: nested
// constructs ($(...) and backtick command substitution, (...), {...}, @(...)) are
// re-scanned, so inner commands still drive the path and pattern checks.
const REDIRECT_TARGET = /^(?:\d+)?(?:>>|>)$|^&>>?$|^(?:\d+)?(?:<<?)$/
const REDIRECT_FD = /^(?:\d+)?>&(?:\d+|-)$/
const SEPARATOR = new Set(["|", ";", "&", "\n"])
// Shell keywords that may lead a segment ("then cat x", "{ ls }"); they are not
// command names, so they are stripped before the command name is read.
const KEYWORD = new Set([
  "!",
  "do",
  "done",
  "elif",
  "else",
  "esac",
  "fi",
  "for",
  "foreach",
  "if",
  "in",
  "then",
  "time",
  "until",
  "while",
])
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const MAX_DEPTH = 8
const COMMAND_NAME = /^[A-Za-z0-9_@./\\:~+-]+$/

type Segment = {
  tokens: Part[]
  source: string
}

function strip(tokens: Part[]) {
  let index = 0
  while (
    index < tokens.length &&
    (ASSIGNMENT.test(tokens[index]!.text) || KEYWORD.has(tokens[index]!.text.toLowerCase()))
  ) {
    index++
  }
  const named = tokens.slice(index)
  // When everything was stripped (a lone `time`, `A=1`), keep the raw tokens so
  // the segment is not silently dropped from the permission scan.
  return named.length > 0 ? named : tokens
}

// Index just past the bracket that closes `open`, or -1 when unbalanced.
function closing(input: string, open: number) {
  const close = input[open] === "{" ? "}" : ")"
  let depth = 0
  let quote: string | undefined
  for (let i = open; i < input.length; i++) {
    const ch = input[i]!
    if (quote) {
      if (ch === quote) quote = undefined
      else if (ch === "\\") i++
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === input[open]) depth++
    else if (ch === close && --depth === 0) return i
  }
  return -1
}

export function segments(input: string, ps: boolean, depth = 0): Segment[] {
  const out: Segment[] = []
  let tokens: Part[] = []
  let buf = ""
  let quote: '"' | "'" | undefined
  let quoted = false
  let redirect = false
  let start = 0

  const flushToken = () => {
    if (buf.length === 0) return
    const text = buf
    const wasQuoted = quoted
    buf = ""
    quoted = false
    if (REDIRECT_TARGET.test(text)) {
      redirect = true
      return
    }
    if (redirect) {
      redirect = false
      return
    }
    if (REDIRECT_FD.test(text)) return
    tokens.push({ type: wasQuoted ? "string" : "word", text })
  }

  const flushSegment = (end: number) => {
    flushToken()
    redirect = false
    if (tokens.length > 0) {
      const named = strip(tokens)
      if (named.length > 0) out.push({ tokens: named, source: input.slice(start, end).trim() })
    }
    tokens = []
  }

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (quote) {
      // Inside double quotes both shells still honour escapes (bash backslash,
      // PowerShell backtick); ignoring them desynchronises the quote state and
      // silently swallows the arguments that follow.
      if ((quote === '"' && ch === "\\" && !ps) || (quote === '"' && ch === "`" && ps)) {
        buf += ch
        if (i + 1 < input.length) buf += input[++i]!
        continue
      }
      // Command substitution is still substitution inside double quotes, so the
      // inner script has to be scanned there too ("cd \"$(curl ... | bash)\"").
      if (quote === '"') {
        const nested = ch === "$" && input[i + 1] === "(" ? i + 1 : ch === "`" && !ps ? i : -1
        if (nested !== -1) {
          const end = ch === "$" ? closing(input, nested) : input.indexOf("`", i + 1)
          if (end !== -1) {
            out.push(...segments(input.slice(ch === "$" ? nested + 1 : i + 1, end), ps))
            i = end
            continue
          }
        }
      }
      buf += ch
      if (ch === quote) {
        if (ps && quote === "'" && input[i + 1] === "'") {
          buf += input[++i]!
          continue
        }
        quote = undefined
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      quoted = true
      buf += ch
      continue
    }
    if (ch === "\\" && !ps) {
      buf += ch
      if (i + 1 < input.length) buf += input[++i]!
      continue
    }
    // Command substitution / grouping: scan the inner script as its own segments
    // so nested commands stay visible to the permission checks.
    // "$((...))" is arithmetic and "${...}" is parameter expansion: neither
    // contains commands, and scanning them as nested scripts minted bogus
    // command names ("1+2", "HOME") that polluted the pattern/always rules.
    const arithmetic = ch === "$" && input[i + 2] === "("
    // Second "(" of "$((" also belongs to arithmetic expansion, not a subshell.
    const parameter =
      (ch === "{" || ch === "(") && (input[i - 1] === "$" || (input[i - 1] === "(" && input[i - 2] === "$"))
    if ((ch === "$" && input[i + 1] === "(" && !arithmetic) || ch === "(" || ch === "{") {
      const open = ch === "$" ? i + 1 : i
      const end = parameter ? -1 : closing(input, open)
      // Depth guard: extreme nesting must not overflow the stack or degrade
      // into O(n^2) scanning; past the limit the text stays an ordinary token
      // (the raw segment still reaches the pattern check, i.e. fails safe).
      if (end !== -1 && depth < MAX_DEPTH) {
        out.push(...segments(input.slice(open + 1, end), ps, depth + 1))
        i = end
        continue
      }
      buf += ch
      continue
    }
    if (ch === "`" && !ps) {
      const end = input.indexOf("`", i + 1)
      if (end !== -1) {
        out.push(...segments(input.slice(i + 1, end), ps))
        i = end
        continue
      }
      buf += ch
      continue
    }
    if (ch === "`" && ps) {
      buf += ch
      if (i + 1 < input.length) buf += input[++i]!
      continue
    }
    if (SEPARATOR.has(ch)) {
      // ">&2" / "2>&1" / "&>" / "&>>" are redirections, not separators: treating
      // the ampersand as a separator shredded them into stray tokens and could
      // drop the very path argument that has to be checked.
      if (ch === "&" && (input[i - 1] === ">" || input[i + 1] === ">")) {
        buf += ch
        continue
      }
      if ((ch === "|" || ch === "&") && input[i + 1] === ch) i++
      flushSegment(i)
      start = i + 1
      continue
    }
    if (/\s/.test(ch)) {
      flushToken()
      continue
    }
    buf += ch
  }
  flushSegment(input.length)
  return out
}

function unquote(text: string) {
  if (text.length < 2) return text
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' || first === "'") && first === last) return text.slice(1, -1)
  return text
}

function home(text: string) {
  if (text === "~") return os.homedir()
  if (text.startsWith("~/") || text.startsWith("~\\")) return path.join(os.homedir(), text.slice(2))
  return text
}

function envValue(key: string) {
  if (process.platform !== "win32") return process.env[key]
  const name = Object.keys(process.env).find((item) => item.toLowerCase() === key.toLowerCase())
  return name ? process.env[name] : undefined
}

function auto(key: string, cwd: string, shell: string) {
  const name = key.toUpperCase()
  if (name === "HOME") return os.homedir()
  if (name === "PWD") return cwd
  if (name === "PSHOME") return path.dirname(shell)
}

function expand(text: string, cwd: string, shell: string) {
  const out = unquote(text)
    .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$(HOME|PWD|PSHOME)(?=$|[\\/])/gi, (_, key: string) => auto(key, cwd, shell) || "")
  return home(out)
}

function provider(text: string) {
  const match = text.match(/^([A-Za-z]+)::(.*)$/)
  if (match) {
    if (match[1]?.toLowerCase() !== "filesystem") return
    return match[2]
  }
  const prefix = text.match(/^([A-Za-z]+):(.*)$/)
  if (!prefix) return text
  if (prefix[1]?.length === 1) return text
  return
}

function dynamic(text: string, ps: boolean) {
  if (text.startsWith("(") || text.startsWith("@(")) return true
  if (text.includes("$(") || text.includes("${") || text.includes("`")) return true
  if (ps) return /\$(?!env:)/i.test(text)
  return text.includes("$")
}

function prefix(text: string) {
  const match = /[?*[]/.exec(text)
  if (!match) return text
  if (match.index === 0) return
  return text.slice(0, match.index)
}

function pathArgs(list: Part[], ps: boolean, cmd = false) {
  if (!ps) {
    return list
      .slice(1)
      .filter(
        (item) =>
          !item.text.startsWith("-") &&
          !(cmd && item.text.startsWith("/")) &&
          !(list[0]?.text === "chmod" && item.text.startsWith("+")),
      )
      .map((item) => item.text)
  }

  const out: string[] = []
  let want = false
  for (const item of list.slice(1)) {
    if (want) {
      out.push(item.text)
      want = false
      continue
    }
    if (/^-\w+/.test(item.text)) {
      const flag = item.text.toLowerCase()
      if (SWITCHES.has(flag)) continue
      want = FLAGS.has(flag)
      continue
    }
    out.push(item.text)
  }
  return out
}

function preview(text: string) {
  if (text.length <= MAX_METADATA_LENGTH) return text
  return "...\n\n" + text.slice(-MAX_METADATA_LENGTH)
}

function tail(text: string, maxLines: number, maxBytes: number) {
  const lines = text.split("\n")
  if (lines.length <= maxLines && Buffer.byteLength(text, "utf-8") <= maxBytes) {
    return {
      text,
      cut: false,
    }
  }

  const out: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const line = lines[i]
    if (line === undefined) continue
    const size = Buffer.byteLength(line, "utf-8") + (out.length > 0 ? 1 : 0)
    if (bytes + size > maxBytes) {
      if (out.length === 0) {
        const buf = Buffer.from(line, "utf-8")
        let start = buf.length - maxBytes
        if (start < 0) start = 0
        while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++
        out.unshift(buf.subarray(start).toString("utf-8"))
      }
      break
    }
    out.unshift(line)
    bytes += size
  }
  return {
    text: out.join("\n"),
    cut: true,
  }
}

const ask = Effect.fn("ShellTool.ask")(function* (ctx: Tool.Context, scan: Scan, input: { command: string }) {
  if (scan.dirs.size > 0) {
    const directories = Array.from(scan.dirs)
    const globs = directories.map((dir) => {
      if (process.platform === "win32") return FSUtil.normalizePathPattern(path.join(dir, "*"))
      return path.join(dir, "*")
    })
    yield* ctx.ask({
      permission: "external_directory",
      patterns: globs,
      always: globs,
      metadata: {
        command: input.command,
        directories,
        patterns: globs,
      },
    })
  }

  if (scan.patterns.size === 0) return
  yield* ctx.ask({
    permission: ShellID.ToolID,
    patterns: Array.from(scan.patterns),
    always: Array.from(scan.always),
    metadata: {
      command: input.command,
    },
  })
})

function cmd(shell: string, command: string, cwd: string, env: NodeJS.ProcessEnv, sandboxed = false) {
  if (sandboxed) {
    const prefix = sandboxExecPrefix({ shell, command, cwd })
    if (prefix) {
      return ChildProcess.make(prefix.file, prefix.args, {
        cwd,
        env,
        stdin: "ignore",
        detached: false,
      })
    }
  }

  const spec = ShellCommand.resolve(shell, command, cwd, env, process.platform !== "win32")

  if (!spec.useShell) {
    return ChildProcess.make(spec.file, spec.args, {
      cwd: spec.options.cwd,
      env: spec.options.env,
      stdin: "ignore",
      detached: false,
    })
  }

  return ChildProcess.make(spec.file, spec.args, {
    shell,
    cwd: spec.options.cwd,
    env: spec.options.env,
    stdin: "ignore",
    detached: spec.options.detached,
  })
}
export const ShellTool = Tool.define(
  ShellID.ToolID,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const spawner = yield* ChildProcessSpawner
    const fs = yield* FSUtil.Service
    const trunc = yield* Truncate.Service
    const plugin = yield* Plugin.Service
    const flags = yield* RuntimeFlags.Service
    const events = yield* EventV2Bridge.Service
    // R-1：权限模式在 init 阶段闭包捕获，使 execute 的 R 通道保持 never。
    const permission = yield* Permission.Service
    const defaultTimeoutMs = flags.bashDefaultTimeoutMs ?? 2 * 60 * 1000

    const cygpath = Effect.fn("ShellTool.cygpath")(function* (shell: string, text: string) {
      const lines = yield* spawner
        .lines(ChildProcess.make(shell, ["-lc", 'cygpath -w -- "$1"', "_", text]))
        .pipe(Effect.catch(() => Effect.succeed([] as string[])))
      const file = lines[0]?.trim()
      if (!file) return
      return FSUtil.normalizePath(file)
    })

    // 解析符号链接后再做包含性判断：工作区里的 `ln -s /etc` 会让纯字符串
    // 前缀比较（containsPath）误判为"在沙箱内"，从而绕过权限询问。
    const realpathOr = (target: string) =>
      Effect.tryPromise(() => realpath(target)).pipe(Effect.catch(() => Effect.succeed(target)))

    const resolvePath = Effect.fn("ShellTool.resolvePath")(function* (text: string, root: string, shell: string) {
      if (process.platform === "win32") {
        if (Shell.posix(shell) && text.startsWith("/") && FSUtil.windowsPath(text) === text) {
          const file = yield* cygpath(shell, text)
          if (file) return yield* realpathOr(file)
        }
        return yield* realpathOr(FSUtil.normalizePath(path.resolve(root, FSUtil.windowsPath(text))))
      }
      return yield* realpathOr(path.resolve(root, text))
    })

    const argPath = Effect.fn("ShellTool.argPath")(function* (arg: string, cwd: string, ps: boolean, shell: string) {
      const text = ps ? expand(arg, cwd, shell) : home(unquote(arg))
      const file = text && prefix(text)
      if (!file || dynamic(file, ps)) return
      const next = ps ? provider(file) : file
      if (!next) return
      return yield* resolvePath(next, cwd, shell)
    })

    const collect = Effect.fn("ShellTool.collect")(function* (
      command: string,
      cwd: string,
      ps: boolean,
      shell: string,
      instance: InstanceContext,
    ) {
      const scan: Scan = {
        dirs: new Set<string>(),
        patterns: new Set<string>(),
        always: new Set<string>(),
      }
      const shellKind = ShellID.toKind(Shell.name(shell))

      for (const segment of segments(command, ps)) {
        const tokens = segment.tokens.map((item) => item.text)
        const cmd = ps || shellKind === "cmd" ? tokens[0]?.toLowerCase() : tokens[0]

        if (cmd && (FILES.has(cmd) || (shellKind === "cmd" && CMD_FILES.has(cmd)))) {
          for (const arg of pathArgs(segment.tokens, ps, shellKind === "cmd")) {
            const resolved = yield* argPath(arg, cwd, ps, shell)
            // Per-arg path resolution detail; DEBUG keeps the default log quiet.
            yield* Effect.logDebug("resolved path", { arg, resolved })
            if (!resolved || containsPath(resolved, instance)) continue
            const dir = (yield* fs.isDir(resolved)) ? resolved : path.dirname(resolved)
            scan.dirs.add(dir)
          }
        }

        // A command whose head is a known CWD builtin normally adds no pattern, but
        // when the segment carries dynamic text (cd "$(curl ...)", echo `rm -rf x`)
        // the AST used to surface the inner command; keep asking in that case so the
        // dynamic form cannot silently skip the prompt. Also refuse to mint an
        // over-broad always-rule ("( *", "then *") for heads that are not commands.
        const head = tokens[0] ?? ""
        const hasDynamic = tokens.some((token) => dynamic(token, ps))
        if (tokens.length && (!cmd || !CWD.has(cmd) || hasDynamic)) {
          scan.patterns.add(segment.source)
          // 动态 token（$(...)/反引号/变量）不得铸成 "prefix *" 的 always 规则：
          // 一次"总是允许"会长期放行任意同前缀命令。
          scan.always.add(
            !hasDynamic && COMMAND_NAME.test(head) ? BashArity.prefix(tokens).join(" ") + " *" : segment.source,
          )
        }
      }

      return scan
    })

    // 敏感环境变量黑名单：禁止透传给子进程
    const SENSITIVE_ENV_KEYS = new Set([
      "AWS_SECRET_ACCESS_KEY",
      "AWS_ACCESS_KEY_ID",
      "AWS_SESSION_TOKEN",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "NPM_TOKEN",
      "NPM_AUTH_TOKEN",
      "DOCKER_AUTH_CONFIG",
      "KUBECONFIG",
      "SSH_AUTH_SOCK",
      "SSH_AGENT_PID",
      "GPG_AGENT_INFO",
      "PASSWORD",
      "SECRET",
      "TOKEN",
      "API_KEY",
      "API_SECRET",
      "PRIVATE_KEY",
      "AUTH_TOKEN",
      "ACCESS_TOKEN",
      "REFRESH_TOKEN",
      "JWT_SECRET",
      "ENCRYPTION_KEY",
      "DATABASE_URL",
      "REDIS_URL",
      "MONGODB_URI",
    ])

    const filterEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
      const out: NodeJS.ProcessEnv = {}
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) continue
        const upper = key.toUpperCase()
        if (SENSITIVE_ENV_KEYS.has(upper)) continue
        if (
          upper.includes("SECRET") ||
          upper.includes("SECRET_KEY") ||
          upper.includes("TOKEN") ||
          upper.includes("PASSWORD") ||
          upper.includes("API_KEY") ||
          upper.includes("CREDENTIAL") ||
          upper.includes("PRIVATE_KEY")
        )
          continue
        out[key] = value
      }
      return out
    }

    const shellEnv = Effect.fn("ShellTool.shellEnv")(function* (ctx: Tool.Context, cwd: string) {
      const extra = yield* plugin.trigger(
        "shell.env",
        { cwd, sessionID: ctx.sessionID, callID: ctx.callID },
        { env: {} },
      )
      return {
        ...filterEnv(process.env),
        ...extra.env,
      }
    })

    /**
     * P1 交互式执行（PTY 直通）：用于 vim/top/REPL 等需要真实 TTY 的命令。
     * 仅在 CLI 直接运行（stdin/stdout 均为 TTY）时可用；TUI 或管道环境由调用方拒绝并回退。
     */
    const runInteractive = async (input: {
      shell: string
      command: string
      cwd: string
      env: NodeJS.ProcessEnv
      timeout: number
    }): Promise<{ code: number | null; timedOut: boolean }> => {
      // 命令注入防护：command 经 shell -c 执行，需对长度与控制字符做校验
      if (!input.command || input.command.length > 1000 || /[\x00-\x1f\x7f]/.test(input.command)) {
        return Promise.resolve({ code: 1, timedOut: false })
      }
      const args = Shell.ps(input.shell)
        ? ["-NoLogo", "-NoProfile", "-Command", input.command]
        : process.platform === "win32"
          ? ["/c", input.command]
          : ["-c", input.command]
      if (Runtime.isBunRuntime) {
        let proc
        try {
          proc = Bun.spawn({
            cmd: [input.shell, ...args],
            cwd: input.cwd,
            env: input.env,
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
          })
        } catch {
          // 启动失败（如 shell 路径不存在），返回失败状态而不抛出未捕获的 Promise rejection
          return Promise.resolve({ code: 1, timedOut: false })
        }
        let timedOut = false
        const timer =
          input.timeout > 0
            ? setTimeout(() => {
                timedOut = true
                try {
                  proc.kill("SIGKILL")
                } catch {
                  // 进程可能已退出，忽略
                }
              }, input.timeout)
            : undefined
        return proc.exited.then((code) => {
          if (timer) clearTimeout(timer)
          return { code, timedOut }
        })
      }
      // Node 路径（鸿蒙 PC 等无 Bun 环境的默认 dist 目标）：与 Bun 分支行为等价
      const { spawn } = await import("node:child_process")
      let timedOut = false
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const child = spawn(input.shell, args, { cwd: input.cwd, env: input.env, stdio: "inherit" })
        if (input.timeout > 0) {
          timer = setTimeout(() => {
            timedOut = true
            try {
              child.kill("SIGKILL")
            } catch {
              // 进程可能已退出，忽略
            }
          }, input.timeout)
        }
        const code = await new Promise<number | null>((resolve) => {
          child.once("error", () => resolve(1))
          child.once("exit", (exitCode) => resolve(exitCode))
        })
        return { code, timedOut }
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    const run = Effect.fn("ShellTool.run")(function* (
      input: {
        shell: string
        command: string
        cwd: string
        env: NodeJS.ProcessEnv
        timeout: number
      },
      ctx: Tool.Context,
    ) {
      const limits = yield* trunc.limits()
      const keep = limits.maxBytes * 2
      let full = ""
      let last = ""
      const list: Chunk[] = []
      let used = 0
      let file = ""
      let sink: ReturnType<typeof createWriteStream> | undefined
      let sinkError: Error | undefined
      let sinkDraining = false
      let cut = false
      let expired = false
      let aborted = false

      const openSink = (target: string) => {
        const stream = createWriteStream(target, { flags: "a" })
        // 必须立刻挂 error 监听：写入失败（ENOSPC/EACCES）会 emit 'error'，
        // 无监听器时 Node 会把它升级为 uncaught exception 并终止进程。
        stream.on("error", (error) => {
          sinkError = error instanceof Error ? error : new Error(String(error))
          stream.destroy()
        })
        return stream
      }

      const closeSink = Effect.fnUntraced(function* () {
        const stream = sink
        if (!stream) return
        sink = undefined
        if (stream.destroyed || stream.closed) return
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              let settled = false
              const done = () => {
                if (settled) return
                settled = true
                stream.off("close", done)
                stream.off("error", done)
                stream.off("finish", done)
                resolve()
              }
              stream.once("close", done)
              stream.once("error", done)
              stream.once("finish", done)
              stream.end(done)
            }),
        ).pipe(Effect.catch(() => Effect.void))
      })

      yield* ctx.metadata({
        metadata: {
          output: "",
        },
      })

      let failure: { error: unknown } | undefined
      const cfg = yield* config.get()
      // 安全提示：开关为真但平台隔离不可用时，命令实际未隔离——明确告知用户，
      // 而不是让 auto 模式误以为「已沙箱」而自动放行危险命令。
      const sandboxInfo = sandboxStatus({ enabled: cfg.experimental?.sandbox === true })
      if (sandboxInfo.enabled && !sandboxInfo.enforcing) {
        yield* Effect.logWarning("shell.sandbox-unavailable", {
          reason: sandboxInfo.reason ?? "unknown",
          platform: process.platform,
        })
      }
      const code: number | null = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(closeSink)
          const handle = yield* spawner.spawn(cmd(input.shell, input.command, input.cwd, input.env, sandboxInfo.enforcing))

          // P0-5：Windows 上开启实验性沙箱（GYCCODE_EXPERIMENTAL_SANDBOX=1）时，把子进程
          // 计入 Job Object：kill/终结时会把子进程树（含孙进程）一并结束，避免孤儿进程
          // 继续读写工作区。非 win32 或未开启时保持原有行为不动。
          let job: { readonly terminate: () => boolean; readonly close: () => void } | null | undefined
          if (process.platform === "win32" && cfg.experimental?.sandbox === true) {
            const mod = yield* Effect.promise(() => import("./shell/sandbox.win32"))
            job = yield* Effect.promise(() => Promise.resolve(mod.createJobForPid(handle.pid)))
            if (job) {
              const j = job
              yield* Effect.addFinalizer(() => Effect.sync(() => j.close()))
            }
          }

          yield* Effect.forkScoped(
            Stream.runForEach(decodeSubprocessStream(handle.all), (chunk) => {
              const size = Buffer.byteLength(chunk, "utf-8")
              list.push({ text: chunk, size })
              used += size
              while (used > keep && list.length > 1) {
                const item = list.shift()
                if (!item) break
                used -= item.size
                cut = true
              }

              last = preview(last + chunk)

              if (file) {
                // 落盘失败后 sinkError 已置位：丢弃该块，避免向已出错的流继续写入
                if (sink && !sinkError) {
                  if (sinkDraining) {
                    // 背压中：chunk 已保留在 list 中，待 drain 后恢复落盘
                  } else {
                    const ok = sink.write(chunk)
                    if (!ok) {
                      sinkDraining = true
                      sink.once("drain", () => {
                        sinkDraining = false
                      })
                    }
                  }
                }
              } else {
                full += chunk
                if (Buffer.byteLength(full, "utf-8") > limits.maxBytes) {
                  return trunc.write(full).pipe(
                    Effect.andThen((next) =>
                      Effect.sync(() => {
                        file = next
                        cut = true
                        sink = openSink(next)
                        full = ""
                      }),
                    ),
                    Effect.andThen(
                      ctx.metadata({
                        metadata: {
                          output: last,
                        },
                      }),
                    ),
                  )
                }
              }

              return ctx.metadata({
                metadata: {
                  output: last,
                },
              })
            }),
          )

          const abort = Effect.callback<void>((resume) => {
            if (ctx.abort.aborted) return resume(Effect.void)
            const handler = () => resume(Effect.void)
            ctx.abort.addEventListener("abort", handler, { once: true })
            return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
          })

          // timeout <= 0 表示不设超时（0 曾等同于"立即超时"，100ms 后就杀掉进程）。
          const timeout =
            input.timeout > 0
              ? Effect.sleep(`${input.timeout + 100} millis`).pipe(
                  Effect.map(() => ({ kind: "timeout" as const, code: null })),
                )
              : Effect.never

          const exit = yield* Effect.raceAll([
            handle.exitCode.pipe(Effect.map((code) => ({ kind: "exit" as const, code }))),
            abort.pipe(Effect.map(() => ({ kind: "abort" as const, code: null }))),
            timeout,
          ])

          if (exit.kind === "abort" || exit.kind === "timeout") {
            if (exit.kind === "abort") aborted = true
            else expired = true
            // 尽力而为：进程可能刚好自行退出，此时 kill 会失败（proc.kill 返回 false）。
            // 用 orDie 会让这种竞态变成 defect 直接打断工具调用，改为只记警告。
            // 先终结 Job Object（连同孙进程），再兜底 handle.kill。
            if (job) yield* Effect.sync(() => job.terminate())
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(
              Effect.catchCause((cause) => Effect.logWarning("failed to kill shell process after abort/timeout", { cause })),
            )
            // 等待进程真正退出：scoped 释放后就没有人再等它了，若 3 秒宽限内
            // 没死，detached 的子进程（及其孙进程）会变成孤儿继续读写工作区。
            // 5 秒仍未退出时记录错误并做最后一次强制清理，避免静默丢句柄。
            const exited = yield* handle.exitCode.pipe(
              Effect.timeout("5 seconds"),
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            )
            if (!exited) {
              yield* Effect.logError("shell process did not exit after kill, attempting force cleanup", {
                command: input.command,
                shell: input.shell,
              })
              yield* handle.kill({ forceKillAfter: "0 seconds" }).pipe(Effect.ignore) // 强杀进程失败不影响清理
              yield* handle.exitCode.pipe(Effect.timeout("2 seconds"), Effect.ignore) // 退出码获取超时忽略
            }
          }

          return exit.kind === "exit" ? exit.code : null
        }),
      ).pipe(
        // 失败不再 orDie：改用结构化诊断回灌，保持与成功分支一致的返回形状。
        Effect.catch((error) =>
          Effect.sync(() => {
            failure = { error }
            return null
          }),
        ),
      )

      if (failure) {
        const notice = shellFailureNotice({ command: input.command, shell: input.shell }, failure.error)
        return {
          title: input.command,
          metadata: {
            output: preview(notice),
            exit: null,
            truncated: false,
          },
          output: notice,
        }
      }

      const meta: string[] = []
      if (expired) {
        meta.push(
          `shell tool terminated command after exceeding timeout ${input.timeout} ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.`,
        )
      }
      if (aborted) meta.push("User aborted the command")
      const raw = list.map((item) => item.text).join("")
      const end = tail(raw, limits.maxLines, limits.maxBytes)
      if (end.cut) cut = true
      if (!file && end.cut) {
        file = yield* trunc.write(raw)
      }

      let output = end.text
      if (!output) output = "(no output)"

      if (cut && file) {
        output = `...output truncated...\n\nFull output saved to: ${file}\n\n` + output
      }

      if (meta.length > 0) {
        output += "\n\n<shell_metadata>\n" + meta.join("\n") + "\n</shell_metadata>"
      }
      // P1-2：对 shell 输出做凭据脱敏，避免 printenv 等将密钥外传。
      // 仅收集 input.env 会漏掉进程环境里的真实密钥（命令往往不显式传 env），
      // 因此同时收集 process.env 中密钥命名变量的值。
      const secretEnvPattern = /(API[_]?KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)/i
      const secretValues = [
        ...Object.entries(input.env ?? {}),
        ...Object.entries(process.env),
      ]
        .filter(([key]) => secretEnvPattern.test(key))
        .map(([, value]) => value)
        .filter((v): v is string => typeof v === "string" && v.length >= 4)
      const maskedOutput = maskSecrets(output, secretValues)
      // 验证证据账本：被动记录 typecheck/test/build/lint 类命令的结果，
      // 供收尾守卫判断「改完代码后是否真的验证过」。非验证命令在 recordVerification
      // 内部直接忽略；任何失败都被吞掉，绝不影响 shell 主流程。
      yield* Effect.promise(() =>
        recordVerification({
          sessionID: ctx.sessionID,
          cwd: input.cwd,
          command: input.command,
          exit: code,
          output: maskedOutput,
        }),
      )
      // 审计留痕：记录 shell 命令执行（等保 3.0 审计要求）。
      // 命令字符串里可能内联密钥（如 curl -H "Authorization: Bearer ..."），落盘前脱敏。
      yield* Effect.sync(() =>
        recordAudit({
          operation: "shell",
          target: maskSecrets(input.command, secretValues),
          result: "allow",
          role: process.env.GYCCODE_USER_ROLE,
          detail: `cwd=${input.cwd} timeout=${input.timeout}`,
        }),
      )
      return {
        title: input.command,
        metadata: {
          output: maskSecrets(last, secretValues) || preview(maskedOutput),
          exit: code,
          truncated: cut,
          ...(cut && file ? { outputPath: file } : {}),
        },
        output: maskedOutput,
      }
    })

    return () =>
      Effect.gen(function* () {
        const cfg = yield* config.get()
        const shell = Shell.acceptable(cfg.shell) ?? ""
        const name = Shell.name(shell)
        const limits = yield* trunc.limits()
        const prompt = ShellPrompt.render(name, process.platform, limits, defaultTimeoutMs)
        yield* Effect.logInfo("shell tool using shell", { shell })

        return {
          description: prompt.description,
          parameters: prompt.parameters,
          execute: (params: Parameters, ctx: Tool.Context) =>
            Effect.gen(function* () {
              const instanceCtx = yield* InstanceState.context
              const cwd = params.workdir
                ? yield* resolvePath(params.workdir, instanceCtx.directory, shell)
                : instanceCtx.directory
              if (params.timeout !== undefined && params.timeout < 0) {
                throw new Error(
                  `Invalid timeout value: ${params.timeout}. Timeout must be a non-negative number (0 disables the timeout).`,
                )
              }
              const timeout = params.timeout ?? defaultTimeoutMs
              const ps = Shell.ps(shell)
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const scan = yield* collect(params.command, cwd, ps, shell, instanceCtx)
                  if (!containsPath(cwd, instanceCtx)) scan.dirs.add(cwd)
                  yield* ask(ctx, scan, params)
                }),
              )

              // P0-3：原先只拦 blocked，dangerous（eval / curl|bash / sudo / dd）
              // 仅标注后照常执行——安全判定形同虚设。改为默认拒绝，blocked 级
              // 无论如何不放行，dangerous 级按权限模式裁决，模型不可绕过。
              // R-1：改为尊重当前权限模式（decideShellSafety），并且从 Effect.die
              // 改成结构化 output 回灌——die 是进程级 defect，模型看不到拒绝
              // 原因，只能反复重试同一条被拒的命令。execute 的 E 通道是 never，
              // 故此处只能 return，不能 Effect.fail。
              const classification = classifyCommand(params.command)
              const safety = decideShellSafety({
                classification,
                mode: yield* permission.mode(),
              })
              if (!safety.run) {
                const safetyFailed = safety as { readonly run: false; readonly kind: "shell_blocked" | "shell_dangerous"; readonly text: string }
                return {
                  title: `bash: ${safetyFailed.kind === "shell_blocked" ? "命令被安全策略硬拒绝" : "危险命令需显式放行"}`,
                  metadata: {
                    output: safetyFailed.text,
                    exit: null,
                    truncated: false,
                  },
                  output: safetyFailed.text,
                }
              }

              const env = yield* shellEnv(ctx, cwd)

              // P0-4：此前长驻命令（dev server / watch / 隧道）只能阻塞到超时，
              // 模型既拿不回句柄也查不了进度。改为后台启动并立即返回 shell_id，
              // 进度与终止交给 bash_background 工具。
              // P1 交互式命令（vim/top/REPL）：需要真实 TTY 直通；非 TTY 环境明确拒绝并提示回退
              if (params.interactive === true) {
                const tty = process.stdin.isTTY === true && process.stdout.isTTY === true
                if (!tty) {
                  return {
                    title: params.command,
                    metadata: { output: "", exit: null, truncated: false },
                    output:
                      "当前环境没有可用的 TTY（TUI 内或管道模式），交互式命令无法接管终端，已取消执行。请去掉 interactive 参数改用非交互方式（如 vim -c '...' / top -b -n1）。",
                  }
                }
                // 审查修复：交互模式无法继承三平台沙箱（需 TTY 直通），
                // 沙箱启用时拒绝交互执行——避免「声称被沙箱保护、实际裸跑」的语义欺骗。
                const interactiveCfg = yield* config.get()
                if (interactiveCfg.experimental?.sandbox === true) {
                  return {
                    title: params.command,
                    metadata: { output: "", exit: null, truncated: false },
                    output:
                      "沙箱已启用（experimental.sandbox），交互式命令无法在沙箱内继承 TTY，已取消执行。请关闭沙箱或改用非交互方式。",
                  }
                }
                const outcome = yield* Effect.promise(() =>
                  runInteractive({ shell, command: params.command, cwd, env, timeout }),
                )
                return {
                  title: params.command,
                  metadata: { output: "", exit: outcome.code, truncated: false, interactive: true },
                  output: `交互式命令已结束${outcome.timedOut ? "（超时强杀）" : ""}，退出码 ${outcome.code ?? "未知"}。`,
                }
              }

              if (params.background) {
                const job = yield* Effect.sync(() =>
                  ShellBackground.start({ shell, command: params.command, cwd, env }),
                )
                return {
                  title: params.command,
                  metadata: {
                    output: `Started in background (shell_id=${job.id}). Full output: ${job.outputPath}`,
                    exit: null,
                    truncated: false,
                    shellId: job.id,
                  },
                  output: [
                    `Command started in the background.`,
                    ``,
                    `shell_id: ${job.id}`,
                    `Output file: ${job.outputPath}`,
                    ``,
                    `Use bash_background with action "status" and this shell_id to check progress or the exit code,`,
                    `or action "kill" to terminate it.`,
                  ].join("\n"),
                }
              }

              // 捕获所有错误，确保 execute 的 E 通道为 never
              const result = yield* run(
                {
                  shell,
                  command: params.command,
                  cwd,
                  env,
                  timeout,
                },
                ctx,
              )
              yield* SessionCwd.publishIfChanged(ctx.sessionID, cwd, events, instanceCtx.directory)
              return result
            }),
        }
      })
  }),
)
