import { readStdin } from "@core/util/read-stdin"
import { logError, logWarn } from "@core/observability/log-error"
import { installConsoleLogSink } from "@core/observability/console-sink"
import { Global } from "@core/global"
import { cmd } from "./cmd"
import { Rpc } from "@/util/rpc"
import { type rpc } from "../tui/worker"
import path from "path"
import { fileURLToPath } from "url"
import { UI } from "../ui"
import { errorMessage } from "@gyccode/tui/util/error"
import { withNetworkOptions, resolveNetworkOptionsNoConfig, hasArg } from "../network"
import { Filesystem } from "@/util/filesystem"
import type { GlobalEvent } from "@gyccode/protocol/v2"
import type { EventSource } from "@gyccode/tui/context/sdk"
import { writeHeapSnapshot } from "v8"
import { win32InstallCtrlCGuard } from "@gyccode/tui/terminal-win32"
import { tuiTiming } from "@gyccode/tui/util/timing"
import { installTuiErrorAuditSink } from "@gyccode/tui/util/error-audit-sink"
import { createWorkerPool } from "../tui/worker-pool"

declare global {
  const GYCCODE_WORKER_PATH: string
}

type RpcClient = ReturnType<typeof Rpc.client<typeof rpc>>

function createWorkerFetch(client: () => RpcClient): typeof fetch {
  const fn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const body = request.body ? await request.text() : undefined
    const result = await client().call("fetch", {
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers.entries()),
      body,
    })
    return new Response(result.body, {
      status: result.status,
      headers: result.headers,
    })
  }
  return fn as typeof fetch
}

function createEventSource(client: () => RpcClient): EventSource {
  return {
    subscribe: async (handler) => {
      // P0-3：worker 崩溃重启 / 空闲卸载后会重建 client 并清空旧监听器。
      // 若只在 subscribe 时绑一次，界面将永久收不到 global.event —— 表现为
      // 「会话不再刷新、状态卡住」的假死。这里持有当前绑定，并在 client
      // 实例发生变化时自动把订阅迁移到新实例。
      let bound = client()
      let off = bound.on<GlobalEvent>("global.event", (e) => {
        handler(e)
      })
      let stopped = false
      const reattach = () => {
        if (stopped) return
        let next: RpcClient
        try {
          next = client()
        } catch {
          // 重建窗口内取 client 可能抛错，下一轮再试
          return
        }
        if (next === bound) return
        off?.()
        bound = next
        off = bound.on<GlobalEvent>("global.event", (e) => {
          handler(e)
        })
      }
      // 轻量巡检（1s）：ensureWorker 会复用存活 worker 的 client，
      // 因此正常路径下 next === bound，零副作用；只在真正重建后才重绑。
      const timer = setInterval(reattach, 1000)
      ;(timer as { unref?: () => void }).unref?.()
      return () => {
        stopped = true
        clearInterval(timer)
        off?.()
      }
    },
  }
}

async function target() {
  if (typeof GYCCODE_WORKER_PATH !== "undefined") return GYCCODE_WORKER_PATH
  // dist 入口产物扁平化为 dist/index.js + dist/worker.js（见 build.mjs 的 naming 配置）；
  // 源码直跑时本文件位于 src/cli/cmd/，worker 在同包的 ../tui/worker.ts。
  const dist = new URL("./worker.js", import.meta.url)
  if (await Filesystem.exists(fileURLToPath(dist))) return dist
  const source = new URL("../tui/worker.ts", import.meta.url)
  if (await Filesystem.exists(fileURLToPath(source))) return source
  // 两者皆不存在只可能发生在 dist 产物缺 worker.js 时：返回 dist 候选，令 Worker 构造
  // 报错直接点名缺失的 dist/worker.js。若此处回退源码路径，dist 下会解析出构建时就不
  // 存在的位置（<安装根>/tui/worker.ts），把排查引向错误方向。
  return dist
}

async function input(value?: string) {
  const piped = process.stdin.isTTY ? undefined : await readStdin()
  if (!value) return piped
  if (!piped) return value
  return piped + "\n" + value
}

export function resolveThreadDirectory(project?: string, envPWD = process.env.PWD, cwd = process.cwd()) {
  const root = Filesystem.resolve(envPWD ?? cwd)
  if (project) return Filesystem.resolve(path.isAbsolute(project) ? project : path.join(root, project))
  return Filesystem.resolve(cwd)
}

export const TuiThreadCommand = cmd({
  command: "tui [project]",
  describe: "启动 gyc tui（全屏界面）",
  builder: (yargs) =>
    withNetworkOptions(yargs)
      .positional("project", {
        type: "string",
        describe: "启动 gyc 的路径",
      })
      .option("model", {
        type: "string",
        alias: ["m"],
        describe: "要使用的模型，格式为 provider/model",
      })
      .option("continue", {
        alias: ["c"],
        describe: "继续上一个会话",
        type: "boolean",
      })
      .option("session", {
        alias: ["s"],
        type: "string",
        describe: "要继续的会话 ID",
      })
      .option("fork", {
        type: "boolean",
        describe: "继续会话时派生新会话（与 --continue 或 --session 一起使用）",
      })
      .option("prompt", {
        type: "string",
        describe: "要使用的提示词",
      })
      .option("agent", {
        type: "string",
        describe: "要使用的智能体",
      })
      .option("auto", {
        type: "boolean",
        describe: "自动批准未被明确拒绝的权限（危险！）",
        default: false,
      })
      .option("yolo", {
        type: "boolean",
        hidden: true,
        default: false,
      })
      .option("dangerously-skip-permissions", {
        type: "boolean",
        hidden: true,
        default: false,
      }),
  handler: async (args) => {
    tuiTiming("cmd.tui handler enter")
    // TUI 进程没有 Database.Service，error_audit 的落库 sink 在 app-runtime 那条
    // 链上注入、这里拿不到 —— 不补这一步，渲染/运行期错误在表与日志里都不留痕迹。
    installTuiErrorAuditSink()
    // 主进程同样不能把 logWarn/logError 打到终端：OpenTUI 独占 stdout，一行裸文本
    // 就会糊在界面上。只接管 console（不接管 stdout/stderr —— 渲染器就写在那里）。
    installConsoleLogSink(path.join(Global.Path.log, "gyccode.log"), { run: "tui" })
    const unguard = win32InstallCtrlCGuard()
    try {
      if (args.fork && !args.continue && !args.session) {
        UI.error("--fork 需要配合 --continue 或 --session 使用")
        process.exitCode = 1
        return
      }

      if (args["dangerously-skip-permissions"]) {
        logWarn("cli.tui", "\x1b[33m⚠ 警告：--dangerously-skip-permissions 已禁用所有权限检查，存在安全风险！\x1b[0m")
        logWarn("cli.tui", "\x1b[33m⚠ 此模式下 AI 代理可以执行任何命令，包括删除文件、修改系统配置等危险操作。\x1b[0m")
        logWarn("cli.tui", "\x1b[33m⚠ 仅在受信任的环境中使用，切勿在生产环境或敏感项目中使用。\x1b[0m\n")
      }

      // Resolve relative --project paths from PWD, then use the real cwd after
      // chdir so the thread and worker share the same directory key.
      const next = resolveThreadDirectory(args.project)
      const file = await target()
      try {
        process.chdir(next)
      } catch {
        UI.error("无法切换目录到 " + next)
        return
      }
      const cwd = Filesystem.resolve(process.cwd())

      // TUI 渲染在 Node 主线程（OpenTUI 的 koffi 支持 Node），server 在
      // node:worker_threads 里运行，Rpc 做双通道桥接（替代 Bun Web Worker）。
      // 尽早创建 worker：其模块图求值（effect/server 全家桶，实测 ~2.6s）
      // 与主进程的 TuiConfig/网络选项准备并行，是启动耗时的大头。
      // worker 池（重启链/空闲卸载/堆预算/优雅关闭）封装在 cli/tui/worker-pool.ts。
      const network = resolveNetworkOptionsNoConfig(args)
      const external = hasArg("--port") || hasArg("--hostname") || network.mdns === true
      const pool = createWorkerPool({ file, external })
      const ensureWorker = (): RpcClient => {
        const c = pool.ensure()
        if (c) return c
        // P1-9：熔断后 ensure() 恒返回 undefined，此前直接 exit(1) —— 会丢掉整个会话，
        // 而熔断往往只是瞬时问题（60s 内连续 3 次崩溃，之后进程已恢复）。
        // 先自愈：重置熔断并重试一次；仍失败才提示并退出。
        if (pool.isCircuitOpen()) {
          pool.resetCircuit()
          const retried = pool.ensure()
          if (retried) return retried
        }
        UI.error("TUI worker unavailable (circuit breaker opened after repeated crashes). Restart gyc.")
        process.exit(1)
      }
      // 立即预热：与主进程的 TuiConfig/网络选项准备并行（不等到首请求才冷启）。
      const client = ensureWorker()
      tuiTiming("worker created")
      // 等待 worker RPC 监听就绪，避免主进程过早发起请求导致竞态。
      // 超时保护（2026-08-27 紧急修复）：worker 启动失败/重启窗口时
      // client 为空，无超时则无限轮询——TUI 永久黑屏卡死的主嫌疑根因。
      await new Promise<void>((resolve) => {
        const deadline = Date.now() + 15_000
        const checkReady = () => {
          if (client.pendingCount() === 0 || Date.now() > deadline) {
            resolve()
            return
          }
          setTimeout(checkReady, 20)
        }
        checkReady()
      })
      tuiTiming("worker rpc ready")
      const reload = () => {
        // reload 失败需留痕，否则 SIGUSR2 触发后界面无变化且无从排查
        ensureWorker().call("reload", undefined).catch((e) => {
          logError("cli.tui", e)
        })
      }
      process.on("SIGUSR2", reload)

      const prompt = await input(args.prompt)
      tuiTiming("prompt resolved")
      // 骨架屏并行化：config 获取（模块加载 + 读取解析，实测 ~1.2s）提前 fire
      // 但不 await——与 worker 模块求值、effect/layer 加载并行；Promise 注入
      // TUI 后由首帧骨架屏过渡，配置到达再切换完整树。
      const configPromise = import("@/config/tui").then((m) => m.TuiConfig.get())

      // 懒加载：ServerAuth 仅 --port/--hostname/--mdns 对外暴露时需要，
      // 默认 internal RPC 传输不引入 server/auth 模块图。
      const headers = external ? (await import("@/server/auth")).ServerAuth.headers() : undefined

      const transport = external
        ? {
            url: (await ensureWorker().call("server", network)).url,
            fetch: undefined,
            events: undefined,
            headers,
          }
        : {
            url: "http://gyccode.internal",
            fetch: createWorkerFetch(ensureWorker),
            events: createEventSource(ensureWorker),
          }

      try {
        // 仅 --session 时才需要校验（validateSession 内部对无 sessionID 直接返回）。
        // 懒加载：避免把 @gyccode/protocol/v2 client 全量拉进默认 `gyc tui`
        // 的启动关键路径（主进程模块图实测可省数百毫秒）。
        if (args.session) {
          const { validateSession } = await import("../tui/validate-session")
          await validateSession({
            url: transport.url,
            sessionID: args.session,
            directory: cwd,
            fetch: transport.fetch,
            headers,
          })
        }
        tuiTiming("validateSession done")
      } catch (error) {
        UI.error(errorMessage(error))
        process.exitCode = 1
        return
      }

      setTimeout(() => {
        // 后台检查升级失败不影响当前会话，但必须留痕
        ensureWorker().call("checkUpgrade", { directory: cwd }).catch((error: unknown) => {
          logWarn("cli.tui", "后台升级检查失败，保持当前版本继续用", {
            op: "checkUpgrade",
            error: errorMessage(error),
          })
        })
      }, 1000).unref?.()

      try {
        // 并行加载：此前串行 await 逐个等模块图求值，叠加了后两者的加载耗时
        const [effectMod, layerMod, pluginHostMod] = await Promise.all([
          import("effect"),
          import("../tui/layer"),
          import("@/plugin/tui/runtime"),
        ])
        const { Effect } = effectMod
        const { run } = layerMod
        const { createLegacyTuiPluginHost } = pluginHostMod
        tuiTiming("effect/layer/plugin-host imported")
        await Effect.runPromise(
          run({
            url: transport.url,
            async onSnapshot() {
              const tui = writeHeapSnapshot("tui.heapsnapshot")
              const server = await ensureWorker().call("snapshot", undefined)
              return [tui, server]
            },
            config: configPromise,
            pluginHost: createLegacyTuiPluginHost(),
            directory: cwd,
            fetch: transport.fetch,
            headers: transport.headers,
            events: transport.events,
            args: {
              continue: args.continue,
              sessionID: args.session,
              agent: args.agent,
              model: args.model,
              prompt,
              fork: args.fork,
              auto: args.auto || args.yolo || args["dangerously-skip-permissions"],
            },
          }),
        )
      } finally {
        process.off("SIGUSR2", reload)
        await pool.stop()
      }
    } finally {
      try {
        unguard?.()
      } catch {
        // 进程即将退出，Ctrl+C 守卫移除失败可忽略
      }
    }
    process.exit()
  },
})