// TUI worker pool: worker lifecycle management (extracted from cli/cmd/tui.ts, 2026-08-31 P2-1).
// Responsibilities: spawn / crash auto-restart (exponential backoff + restart budget) /
// idle unload (extreme memory saving) / heap budget (resourceLimits fixes dual isolate FatalOOM) /
// graceful shutdown.
// RPC bridging (fetch/EventSource adapters) remains in cmd/tui.ts — they are transport layer concerns.
import { Worker } from "node:worker_threads"
import path from "node:path"
import os from "node:os"
import { appendFile, mkdir } from "node:fs/promises"
import { Global } from "@gyccode/core/global"
import { Rpc } from "@/util/rpc"
import { withTimeout } from "@/util/timeout"
import { logError } from "@core/observability/log-error"
import type { rpc } from "./worker"

type RpcClient = ReturnType<typeof Rpc.client<typeof rpc>>

// resourceLimits (fixes FatalOOM crashes): worker isolate inherits main process
// --max-old-space-size when unlimited; dual isolates can each grow to that value,
// plus OpenTUI native memory. On ~4GB machines V8 C++ layer (TurboFan compiler/
// address space allocation) exhausts memory before JS heap guard, triggering
// uncaught FatalOOM abort (crashes within minutes). With resourceLimits set,
// worker heap OOM throws catchable RangeError in worker, worker.ts detects and
// exits proactively, pool auto-restarts for self-healing.
export function workerHeapLimits(): { maxOldGenerationSizeMb: number; maxYoungGenerationSizeMb: number } {
  const explicit = Number(process.env.GYC_WORKER_OLD_SPACE)
  if (Number.isFinite(explicit) && explicit > 0) {
    return { maxOldGenerationSizeMb: Math.round(explicit), maxYoungGenerationSizeMb: 64 }
  }
  const totalMb = Math.floor(os.totalmem() / 1024 / 1024)
  // 2026-08-27 empirical fix: 4GB machine main process ~800MB resident + worker 1024MB budget,
  // combined with system exceeds physical memory -> Windows paging -> continuous disk I/O (heat/
  // noise primary cause). Worker lowered to 768MB: main+worker ~1.6GB, leaving
  // ~2.4GB headroom for system; OOM triggers existing exit(12) auto-restart self-heal.
  const oldMb = totalMb <= 4096 ? 768 : totalMb <= 8192 ? 1536 : 2048
  return { maxOldGenerationSizeMb: oldMb, maxYoungGenerationSizeMb: 64 }
}

export type WorkerPool = {
  /** Worker alive: return client directly; after idle unload (or crash restart window) recreate on demand. */
  ensure: () => RpcClient | undefined
  /** Notify pool of activity (reset idle timer). */
  touch: () => void
  /** Graceful shutdown: shutdown RPC (5s timeout) then terminate. */
  stop: () => Promise<void>
  /** Check if pool is in circuit-breaker open state (too many restarts). */
  isCircuitOpen: () => boolean
  /**
   * 手动重置熔断（P1-9）。
   * 熔断后 ensure() 恒返回 undefined、成功计数不再增长 → 没有自愈路径，
   * 界面会一直「假死」。提供显式重置，供 UI 提示用户后恢复。
   */
  resetCircuit: () => void
}

export function createWorkerPool(opts: {
  file: URL | string
  external: boolean
  /**
   * 会话是否正在生成（P1-9）。
   * 为 true 时跳过空闲卸载——pendingCount 只反映 RPC 请求，
   * 覆盖不到「已提交、正在流式生成」的状态，否则会聊到一半被卸载。
   */
  isBusy?: () => boolean
}): WorkerPool {
  let currentWorker: Worker | undefined
  let currentClient: RpcClient | undefined
  let restarts = 0
  let successfulRuns = 0
  const MAX_WORKER_RESTARTS = 3
  const RESTART_WINDOW_MS = 60_000 // reset restarts after 60s of success
  let circuitOpen = false
  let lastRestartAt = 0
  // spawning 守卫：防止多个并发 ensure() 调用同时触发 spawnWorker，
  // 导致重复创建 Worker。spawnWorker 是同步的，但守卫可防止未来
  // 异步化时的 TOCTOU 竞态。
  let spawning = false

  // Idle unload (saves memory): after no RPC activity for idleSec, terminate worker.
  // Typical resident 200-400MB (isolate overhead + effect/drizzle/ai-sdk modules + instance).
  // Next ensure() respawns (~2.6s cold start). MostMessage handled by worker via
  // node buffering when idle. External mode (--port) must disable this:
  // GYC_TUI_IDLE_UNLOAD_SEC tunes (0 = disable). Default 10 minutes.
  const IDLE_UNLOAD_SEC = Number(process.env.GYC_TUI_IDLE_UNLOAD_SEC ?? 600)
  let lastActiveAt = Date.now()
  let stopped = false

  const touchActive = () => {
    lastActiveAt = Date.now()
  }

  const tryResetRestartBudget = () => {
    const now = Date.now()
    if (now - lastRestartAt > RESTART_WINDOW_MS) {
      restarts = 0
      circuitOpen = false
    }
  }

  const spawnWorker = (): Worker => {
    tryResetRestartBudget()

    const worker = new Worker(opts.file, {
      env: Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ),
      resourceLimits: workerHeapLimits(),
    })
    currentWorker = worker
    // fetch 是 HTTP 桥：单次调用覆盖整个请求（含流式响应），长推理轮次可达十余分钟。
    // 流的截止时间由 LLM 层的 first-token / 空闲超时与用户取消负责，这里必须关闭
    // RPC 层的固定总时限，否则长轮次会被 RPC 层以「timed out after 300000ms」误杀。
    currentClient = Rpc.client<typeof rpc>(worker, {
      onActivity: touchActive,
      methodTimeouts: { fetch: 0 },
    })

    // Worker crash exit: log and auto-restart (with restart budget); TUI process survives,
    // session state restored from disk via InstanceStore.
    worker.on("exit", (code) => {
      if (code === 0 || stopped) return
      // Reject pending requests (promises in flight; dispose will fail them)
      currentClient?.dispose(new Error(`Worker process exited, code ${code}`))
      currentWorker = undefined
      currentClient = undefined

      lastRestartAt = Date.now()
      const delayMs = Math.min(2000 * 2 ** restarts, 8000)
      restarts += 1

      void mkdir(Global.Path.log, { recursive: true })
        .then(() =>
          appendFile(
            path.join(Global.Path.log, "gyccode.log"),
            `timestamp=${new Date().toISOString()} level=Error run=main worker-exit code=${code} restart=${restarts}/${MAX_WORKER_RESTARTS} delay=${delayMs}ms\n`,
          ),
        )
        .catch(() => {
          // 纯诊断旁路：worker 已退出，日志写失败不改变重启决策
        })

      if (restarts > MAX_WORKER_RESTARTS) {
        circuitOpen = true
        // 熔断后自动恢复：5 分钟后尝试重新 spawn worker，避免长期「假死」无自愈路径
        setTimeout(() => {
          if (stopped) return
          resetCircuit()
          if (!currentWorker) {
            try {
              spawnWorker()
            } catch (e) {
              logError("cli.tui", e, { code, restarts })
            }
          }
        }, 5 * 60_000).unref?.()
        return
      }

      setTimeout(() => {
        if (stopped) return
        // ensure may have already respawned (new request arrived during restart window),
        // in which case currentWorker is already set; skip duplicate spawn.
        if (currentWorker) return
        try {
          spawnWorker()
        } catch (e) {
          // Worker restart failure must be silent; otherwise TUI main thread crashes.
          logError("cli.tui", e, { code, restarts })
        }
      }, delayMs).unref?.()
    })

    return worker
  }

  const ensure = (): RpcClient | undefined => {
    if (currentWorker && currentClient) {
      successfulRuns++
      if (successfulRuns > 10 && !circuitOpen) {
        // After sustained success, gradually reset restart budget
        tryResetRestartBudget()
      }
      return currentClient
    }
    if (circuitOpen) {
      return undefined // Caller must handle this (show error to user)
    }
    if (spawning) {
      return currentClient
    }
    spawning = true
    spawnWorker()
    spawning = false
    return currentClient
  }

  // Idle unload timer (runs every minute): pending=0 && idle timeout && not external -> terminate.
  // external (--port/--hostname/--mdns service) workers host HTTP server, unload would kill service.
  const idleTimer = IDLE_UNLOAD_SEC > 0
    ? setInterval(() => {
        if (stopped || !currentWorker || !currentClient) return
        if (opts.external) return
        if (currentClient.pendingCount() > 0) return
        // P1-9：会话正在生成时不得卸载。pendingCount 只统计 RPC 请求，
        // 而流式生成期可能长时间无新 RPC → 会被误判为空闲并卸载，表现为「聊到一半断」。
        if (opts.isBusy?.() === true) return
        if (Date.now() - lastActiveAt < IDLE_UNLOAD_SEC * 1000) return
        const worker = currentWorker
        currentWorker = undefined
        currentClient.dispose(new Error("worker idle unloaded"))
        currentClient = undefined
        worker.removeAllListeners("exit")
        worker.terminate()
        void appendFile(
          path.join(Global.Path.log, "gyccode.log"),
          `timestamp=${new Date().toISOString()} level=Info run=main worker-idle-unloaded\n`,
        ).catch(() => {
          // 纯诊断旁路：空闲卸载已生效，记日志失败无需处理
        })
      }, 60_000)
    : undefined
  idleTimer?.unref?.()

  const stop = async () => {
    if (stopped) return
    stopped = true
    if (idleTimer) clearInterval(idleTimer)
    if (currentWorker && currentClient) {
      // Graceful shutdown with timeout/fallback (process will exit anyway).
      await withTimeout(currentClient.call("shutdown", undefined), 5000).catch(() => {
        // 优雅关闭超时属预期路径：下方 terminate 兜底，进程随后退出
      })
    }
    currentWorker?.terminate()
    currentWorker = undefined
    currentClient = undefined
  }

  const isCircuitOpen = (): boolean => circuitOpen

  const resetCircuit = (): void => {
    // 熔断后 ensure() 恒返回 undefined，成功计数不再增长 → 无自愈路径。
    // 显式重置给 UI 一个恢复入口（提示用户后重试即可）。
    restarts = 0
    successfulRuns = 0
    circuitOpen = false
    lastRestartAt = 0
  }

  return { ensure, touch: touchActive, stop, isCircuitOpen, resetCircuit }
}