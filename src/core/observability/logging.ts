import { Cause, Formatter, Logger, type LogLevel } from "effect"
import path from "path"
import { appendFile, mkdir, rename, stat } from "fs/promises"
import { Global } from "../global"
import { runID } from "./shared"
import { dispatchErrorAudit, type ErrorAuditRecord } from "./error-audit"
import { extractSessionID, logWarn } from "./log-error"

// Cap the on-disk log so a long-running (24h+) session cannot grow it without
// bound. The newest log is always "gyccode.log"; when it exceeds the cap it is
// rotated to "gyccode.log.1" (previous rotated copies are discarded).
const MAX_LOG_BYTES = 5 * 1024 * 1024
const ROTATE_CHECK_INTERVAL_MS = 5000
// Serialize appends so log lines stay ordered (fire-and-forget would interleave).
let writeQueue: Promise<void> = Promise.resolve()
// Directories already created (or confirmed creatable) this process — avoids a
// mkdir syscall on every flush. Global 现在惰性建目录，日志写入不能假设目录已存在。
const ensuredDirs = new Set<string>()
// 连续日志写入失败计数，连续 5 次失败后通过 logWarn 上报一次，避免完全静默。
let logWriteFailures = 0

// 轮转检查按文件节流。旁路直写（app.tsx/worker 等直接 appendFile）不经过
// fileLogger 的写入队列，若只在队列内检查，fileLogger 沉默期间日志会无限
// 增长；这里是唯一入口，fileLogger 与周期守护共用。
const lastRotateCheck = new Map<string, number>()

export function rotateIfNeeded(file: string): void {
  const now = Date.now()
  if (now - (lastRotateCheck.get(file) ?? 0) < ROTATE_CHECK_INTERVAL_MS) return
  lastRotateCheck.set(file, now)
  writeQueue = writeQueue.then(async () => {
    try {
      const info = await stat(file)
      if (info.size > MAX_LOG_BYTES) {
        // 日志轮转时旧文件可能已被占用或不存在，失败不阻断写入
        await rename(file, `${file}.1`).catch((error) => {
          // 轮转失败不能静默：否则 gyccode.log 会一直增长并突破 MAX_LOG_BYTES
          process.stderr.write(`gyccode: 日志轮转失败 ${file}: ${String(error)}\n`)
        })
      }
    } catch {
      // File may not exist yet; nothing to rotate.
    }
  })
}

// 周期守护：即使 fileLogger 完全无写入，也保证超限日志在秒级内被轮转。
// 进程级单例：模块作用域只有一个 interval，入口有 `if (rotationGuard) return`
// 守卫，重复调用不会堆积；已 unref()，不持有事件循环，进程退出既不需要
// 清、也不会被它拖住。不存在「该清理的时机」—— 轮转要求「进程活着就
// 一直生效」，唯一能停的时刻就是进程退出。
let rotationGuard: NodeJS.Timeout | undefined
export function startRotationGuard(file: string): void {
  if (rotationGuard) return
  rotationGuard = setInterval(() => rotateIfNeeded(file), ROTATE_CHECK_INTERVAL_MS)
  rotationGuard.unref?.()
}


// Throttle repeated log lines so a failing provider (e.g. a 60s header
// timeout retried 3x per step) or a busy loop cannot flood the log file with
// identical entries. Same run + level + message within the window collapses
// to one line. Applied to WARN and above, where repeated noise is most costly.
const THROTTLE_MS = 60_000
const THROTTLE_MAX_KEYS = 200
const lineThrottle = new Map<string, { time: number }>()

function suppressedLine(key: string): boolean {
  const now = Date.now()
  const hit = lineThrottle.get(key)
  if (hit && now - hit.time < THROTTLE_MS) return true
  if (lineThrottle.size >= THROTTLE_MAX_KEYS) {
    const oldest = lineThrottle.keys().next().value
    if (oldest !== undefined) lineThrottle.delete(oldest)
  }
  lineThrottle.set(key, { time: now })
  return false
}

// INFO-level noise (e.g. per-step lifecycle logs) is bounded by default INFO
// level filtering; WARN/ERROR get the throttle on top.
function shouldThrottle(level: string): boolean {
  return level === "Error" || level === "Warning"
}

function formatter(id: string = runID) {
  return Logger.map(Logger.formatStructured, (output) => {
    const messages = Array.isArray(output.message) ? output.message : [output.message]
    return [
      ["timestamp", output.timestamp],
      ["level", output.level],
      ["run", id],
      ...messages.flatMap((value) => (plain(value) ? flatten(value) : [["message", value] as const])),
      ...(output.cause === undefined ? [] : [["cause", output.cause] as const]),
      ...flatten(output.spans),
      ...flatten(output.annotations),
    ]
      .map(([key, value]) => `${key}=${format(value)}`)
      .join(" ")
  })
}

function flatten(
  input: Record<string, unknown>,
  prefix = "",
  seen = new WeakSet<object>(),
): Array<readonly [string, unknown]> {
  if (seen.has(input)) return [[prefix, "[Circular]"]]
  seen.add(input)
  const entries = Object.entries(input)
  if (entries.length === 0 && prefix) return [[prefix, input]]
  return entries.flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key
    return plain(value) ? flatten(value, path, seen) : [[path, value] as const]
  })
}

function plain(input: unknown): input is Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false
  const prototype = Object.getPrototypeOf(input)
  return prototype === Object.prototype || prototype === null
}

function format(input: unknown) {
  const value = typeof input === "string" ? input : Formatter.format(input)
  return /^[^\s="\\]+$/.test(value) ? value : JSON.stringify(value)
}

// Batch log lines in memory and flush them with a single appendFile every
// FLUSH_INTERVAL_MS (or when the buffer fills). Collapsing many small writes
// into one large write drastically cuts disk activity, which matters on
// spinning disks where each write triggers an audible head seek. The trailing
// <1s of logs may be lost on exit (timer is unref'd); acceptable for
// diagnostics.
const FLUSH_INTERVAL_MS = 1000
const FLUSH_MAX_LINES = 500

export function fileLogger(file = path.join(Global.Path.log, "gyccode.log"), id: string = runID) {
  const fmt = formatter(id)
  startRotationGuard(file)
  let pending: string[] = []
  let flushTimer: NodeJS.Timeout | undefined

  const drain = () => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
    if (pending.length === 0) return
    const chunk = pending.join("")
    pending = []
    // 轮转由 startRotationGuard 的每 5s 守护定时器负责，drain 内不再
    // 同步 stat，避免每次 flush 都触发文件系统调用。
    const dir = path.dirname(file)
    const ensureDir = ensuredDirs.has(dir)
      ? Promise.resolve()
      : mkdir(dir, { recursive: true }).then(
          () => {
            ensuredDirs.add(dir)
          },
          () => {},
        )
    const append = () =>
      ensureDir
        .then(() => appendFile(file, chunk))
        .catch(() => {
          // Never let a logging failure crash the session.
          logWriteFailures += 1
          if (logWriteFailures % 5 === 0) {
            logWarn("core.logging", `日志写入连续失败 ${logWriteFailures} 次，后续日志可能丢失`, { file })
          }
        })
    // 双参 then：链上任一环 reject 时本次 append 仍会执行。
    // 单参 then 会在前置 reject 后静默吞掉此后所有日志写入。
    writeQueue = writeQueue.then(append, append)
  }

  return Logger.make((options) => {
    if (shouldThrottle(options.logLevel)) {
      const key = `${id}:${options.logLevel}:${String(options.message)}`
      if (suppressedLine(key)) return
    }
    pending.push(fmt.log(options) + "\n")
    if (pending.length >= FLUSH_MAX_LINES) {
      drain()
      return
    }
    if (!flushTimer) {
      flushTimer = setTimeout(drain, FLUSH_INTERVAL_MS)
      // Do not keep the process alive just to flush trailing log lines.
      flushTimer.unref?.()
    }
  })
}

const stderrLogger = Logger.make((options) => process.stderr.write(formatter().log(options) + "\n"))

// auditLogger：把 Effect 通道（Effect.logError/logWarning）的 Error/Warning 映射进
// error_audit 落库旁路。此前只有 logError/logWarn 帮助函数（log-error.ts）落库，
// Effect 框架通道 32 文件 85 处调用点是观测盲区。
// 只映射 Error/Warning 两级：writeErrorAudit 失败走 logDebug（error-audit.ts:71），
// Debug 不进本 logger，故无递归；Info 热路径日志同样被此过滤挡在库外。
//
// effect 4.0 的 `Effect.logError("msg", { field })` 第二参数是 message 数组的后续
// GYCCODE_AUDIT_DEBUG=1 时，Effect 通道的 Debug 日志也落入 error_audit 表，
// 用于排查调试场景下的链路盲区。生产环境保持关闭，避免写盘放大。
const AUDIT_DEBUG = process.env.GYCCODE_AUDIT_DEBUG === "1"

// 元素（见 Logger.formatStructured 的 Array.ensure(message)），Fiber 级 CurrentLogAnnotations
// 在 Logger.make 的 Options 里拿不到——所以附加字段从 message 数组提取。
export function toAuditRecord(options: {
  logLevel: string
  message: unknown
  cause: unknown
}): ErrorAuditRecord | undefined {
  if (
    options.logLevel !== "Error" &&
    options.logLevel !== "Warning" &&
    !(AUDIT_DEBUG && options.logLevel === "Debug")
  ) {
    return undefined
  }
  const parts = Array.isArray(options.message) ? options.message : [options.message]
  const [head, ...rest] = parts
  let message = typeof head === "string" ? head : JSON.stringify(head)
  // 空 Cause（reasons 空）不拼接；照 Logger.formatStructured 的判断（dist/Logger.js:523）。
  if (options.cause !== undefined) {
    const pretty = Cause.pretty(options.cause as Cause.Cause<unknown>)
    if (pretty) message += ` :: ${pretty}`
  }
  const restObjects = rest.filter(
    (part): part is Record<string, unknown> => typeof part === "object" && part !== null,
  )
  const fields = restObjects.length > 0 ? Object.assign({}, ...restObjects) : {}
  return {
    scope: "effect.log",
    message,
    level: options.logLevel === "Error" ? "error" : options.logLevel === "Warning" ? "warn" : options.logLevel === "Debug" ? "debug" : "info",
    sessionID: extractSessionID(fields),
    fields,
  }
}

export const auditLogger = Logger.make((options) => {
  const record = toAuditRecord({
    logLevel: options.logLevel,
    message: options.message,
    cause: options.cause,
  })
  if (!record) return
  dispatchErrorAudit(record)
})

export function minimumLogLevel() {
  const value = process.env.GYCCODE_LOG_LEVEL?.toUpperCase()
  const levels = {
    DEBUG: "Debug",
    INFO: "Info",
    WARN: "Warn",
    ERROR: "Error",
  } as const satisfies Record<string, LogLevel.LogLevel>
  return value && value in levels ? levels[value as keyof typeof levels] : levels.INFO
}

export function loggers() {
  const base = [fileLogger(), auditLogger]
  return process.env.GYCCODE_PRINT_LOGS === "1" ? [...base, stderrLogger] : base
}

export * as Logging from "./logging"
