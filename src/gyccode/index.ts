import yargs from "yargs"
import type { Argv } from "yargs"
import { hideBin } from "yargs/helpers"
import { Effect } from "effect"
import { existsSync } from "fs"
import { homedir, EOL } from "os"
import { join } from "path"

import { COMMANDS, COMMAND_KEYS, HIDDEN_COMMANDS_SET, registerTui, registerCommand } from "./command-registry"
import { InstallationVersion } from "@gyccode/core/installation/version"
import { requireBase, EXIT_CODE_LICENSE_REQUIRED } from "./license/license-guard"
import { activate } from "./license/superuser"
import { machineId } from "./license/machine-id"

// Lazy-load helpers: only import heavy modules when actually needed.
let _dotenvLoaded = false
let _tuiGuardLoaded = false
let _uiLoaded = false
let _heapStarted = false

async function loadDotenv(): Promise<void> {
  if (_dotenvLoaded) return
  _dotenvLoaded = true
  const { default: dotenv } = await import("dotenv")
  const ENV_FILES = [
    join(homedir(), ".gyc", ".env"),
    join(homedir(), ".codex", ".env"),
    join(process.cwd(), ".env"),
  ]
  // 禁止注入的危险环境变量（影响子进程行为、安全边界）
  const BLOCKLISTED_ENVS = new Set([
    // PATH 相关
    "PATH", "PATHEXT",
    // Node.js 相关
    "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "NODE_PATH",
    // SSL/TLS 证书
    "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "CA_BUNDLE",
    // Python 相关
    "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP",
    // 动态链接库（Linux/macOS）
    "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH",
    // Shell 配置
    "PS1", "PS2", "PS3", "PS4", "IFS", "ENV", "BASH_ENV", "PROMPT_COMMAND",
    // 临时目录
    "TMPDIR", "TMP", "TEMP",
    // 用户主目录
    "HOME", "USERPROFILE",
    // 其他危险变量
    "PROMPT", "HISTFILE", "HISTSIZE", "HISTFILESIZE",
  ])
  for (const file of ENV_FILES) {
    if (!existsSync(file)) continue
    // quiet: true 抑制 dotenv v17+ 的启动日志（每个 .env 一行
    // 「◇ injected env (N) from <path>」打到 stderr），避免进入主界面前
    // 出现多行英文。只抑制日志，不影响解析/注入语义。
    const result = dotenv.config({ path: file, override: false, quiet: true })
    if (result.error) continue
    for (const [key, value] of Object.entries(result.parsed || {})) {
      if (process.env[key] !== undefined) continue
      if (BLOCKLISTED_ENVS.has(key)) continue
      process.env[key] = value
    }
  }
}

async function loadTuiGuard(): Promise<void> {
  if (_tuiGuardLoaded) return
  _tuiGuardLoaded = true
  // Windows conhost 默认按系统 ANSI 代码页（CP936/GBK）解码 UTF-8 字节流，
  // 导致 TUI 底部 spinner（Braille 字符）与中文状态文本显示为乱码。启动时
  // 将控制台输出代码页切换为 UTF-8（65001），幂等且对 Windows Terminal 无副作用。
  const { win32InstallUtf8ConsoleGuard } = await import("@gyccode/tui/terminal-win32")
  win32InstallUtf8ConsoleGuard()
}

async function loadUI(): Promise<typeof import("@gyccode/cli/ui")> {
  if (_uiLoaded) return import("@gyccode/cli/ui")
  _uiLoaded = true
  return import("@gyccode/cli/ui")
}

async function startHeap(): Promise<void> {
  if (_heapStarted) return
  _heapStarted = true
  const { Heap } = await import("@gyccode/cli/heap")
  Heap.start()
}

const args = hideBin(process.argv)

function show(out: string, UI: typeof import("@gyccode/cli/ui")) {
  const text = out.trimStart()
  if (!text.startsWith("gyc ")) {
    process.stderr.write(UI.logo() + EOL + EOL)
    process.stderr.write(text + EOL)
    return
  }
  process.stderr.write(out)
}

async function main() {
  // Load .env early (lightweight)
  await loadDotenv()

  const cli = yargs(args)
    .parserConfiguration({ "populate--": true })
    .scriptName("gyc")
    .wrap(100)
    .help("help", "show help")
    .alias("help", "h")
    .version("version", "show version number", InstallationVersion)
    .alias("version", "v")
    .option("print-logs", {
      describe: "print logs to stderr",
      type: "boolean",
    })
    .option("log-level", {
      describe: "log level",
      type: "string",
      choices: ["DEBUG", "INFO", "WARN", "ERROR"],
    })
    .option("pure", {
      describe: "run without external plugins",
      type: "boolean",
    })
    .middleware(async (opts) => {
      if (opts.printLogs) process.env.GYCCODE_PRINT_LOGS = "1"
      if (opts.logLevel) process.env.GYCCODE_LOG_LEVEL = opts.logLevel
      if (opts.pure) {
        process.env.GYCCODE_PURE = "1"
      }

      // Start heap tracking (lazy)
      await startHeap()

      process.env.AGENT = "1"
      process.env.GYCCODE = "1"
      process.env.GYCCODE_CLI = "1"
    })

  // Register commands on demand to keep memory low: only the invoked command
  // (or the default TUI) is loaded at startup. --help registers everything
  // except `db`, which stays a lightweight placeholder so the sqlite dependency
  // is not pulled into the help path.
  const first = args.find((a) => !a.startsWith("-"))
  const isHelp = !first && (args.includes("-h") || args.includes("--help"))

  // License 授权守卫：--help/-h/--version/-v 及 license 指纹/激活命令免检，
  // 其余调用（含 bare gyc 进入 TUI、及所有已注册命令）均需基础授权。
  const licenseFree =
    // 应急绕过（docs/packaging-decision.md「回滚」章节约定）：授权模块导致
    // 启动不可用时，GYCCODE_SKIP_LICENSE=1 保持产品可用。
    process.env.GYCCODE_SKIP_LICENSE === "1" ||
    args.includes("--help") ||
    args.includes("-h") ||
    args.includes("--version") ||
    args.includes("-v") ||
    (first === "license" && (args.includes("fingerprint") || args.includes("activate")))
  if (!licenseFree) {
    requireBase()
  }
  // `--version`/`-v` 不带子命令时直接输出并退出：否则会落入下方 TUI 分支，
  // 为打印一个版本号拉起 OpenTUI + koffi + wasm + server 全模块图，
  // 冷启动实测 5871/5246/3748ms（目标 <3.5s）。
  if (!first && (args.includes("--version") || args.includes("-v"))) {
    console.log(InstallationVersion)
    return
  }

  if (isHelp) {
    for (const key of COMMAND_KEYS) {
      if (HIDDEN_COMMANDS_SET.has(key)) continue
      await registerCommand(cli, COMMANDS[key]!)
    }
    cli.command("db", "database tools")
    // 仅注册隐藏别名 `gyc tui`；默认入口的 `$0` 不在此注册，
    // 否则 yargs 会把 `gyc --help` 当成默认命令的帮助、不再输出全局命令列表
    await registerTui(cli, false)
  } else if (first === "license") {
    // license 指纹 / 激活（手册号白名单）子命令；免检已在上方处理。
    const sub = args[1]
    if (sub === "activate") {
      const manualNo = args[2]
      if (!manualNo) {
        process.stderr.write("用法：gyc license activate <手册号>\n")
        process.exit(1)
      }
      const result = activate(manualNo)
      if (result.ok) {
        process.stdout.write(result.message + "\n")
        process.exit(0)
      }
      process.stderr.write(result.message + "\n")
      process.exit(1)
    }
    if (sub === "fingerprint") {
      process.stdout.write(machineId() + "\n")
      process.exit(0)
    }
    process.stderr.write("用法：gyc license <activate <手册号> | fingerprint>\n")
    process.exit(1)
  } else if (first && COMMANDS[first]) {
    await registerCommand(cli, COMMANDS[first]!)
  } else {
    // 默认入口：bare `gyc` 直接进入全屏 TUI（`gyc tui` 仍可作为隐藏别名使用）
    await registerTui(cli, true)
  }

  cli
    .fail(async (msg, err) => {
      if (
        msg?.startsWith("Unknown argument") ||
        msg?.startsWith("Not enough non-option arguments") ||
        msg?.startsWith("Invalid values:")
      ) {
        if (err) throw err
        const UI = await loadUI()
        cli.showHelp((out) => show(out, UI))
      }
      if (err) throw err
      process.exit(1)
    })
    .strict()

  try {
    // Windows conhost 默认按系统 ANSI 代码页（CP936/GBK）解码 UTF-8 字节流，
    // 导致 TUI 及所有命令的中文/emoji/Braille 输出显示为乱码。对全部非 help
    // 命令安装 UTF-8 控制台守护，而不仅限于 tui/无参数入口：此前 run/session
    // 等非 tui 命令不安装守护，二次会话（先 tui 正常、再 run/session 等即乱码）
    // 即由此而来。win32InstallUtf8ConsoleGuard 在非 Windows/非控制台环境下是
    // 纯 no-op，对所有命令调用安全。
    if (!isHelp) {
      await loadTuiGuard()
    }

    if (args.includes("-h") || args.includes("--help")) {
      const UI = await loadUI()
      await cli.parse(args, (err: Error | undefined, _argv: unknown, out: string) => {
        if (err) throw err
        if (!out) return
        show(out, UI)
      })
    } else {
      await cli.parse()
    }
  } catch (e) {
    const { FormatError } = await import("@gyccode/cli/error")
    const { errorMessage } = await import("./util/error")
    const UI = await loadUI()
    const formatted = FormatError(e)
    if (formatted) UI.error(formatted)
    if (formatted === undefined) {
      UI.error("Unexpected error" + EOL)
      process.stderr.write(errorMessage(e) + EOL)
    }
    // 失败详情（含 ref）已落盘，给出文件位置才能事后归因。
    const { Global } = await import("@gyccode/core/global")
    process.stderr.write(`日志：${join(Global.Path.log, "gyccode.log")}${EOL}`)
    process.exitCode = 1
  }

  // 命令完成后显式退出：Effect 运行时与实例 watcher/定时器句柄会挂住 event loop
  // 仅设 process.exitCode 无法让进程退出（曾致 stats/models/plugin list 等命令输出完成后进程挂起）
  // 与单轮命令的既有退出模式一致；交互式 TUI/循环式 handler 内自行退出，不受影响
  process.exit(process.exitCode ?? 0)
}

main()