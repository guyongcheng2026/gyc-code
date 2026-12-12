// 验证证据账本：被动记录 agent 在代码工作区实际证明过什么。
// 与 hermes verification_evidence 对齐的设计原则：
//   不主动运行检查、不阻塞收尾、不把局部检查升级为「全仓绿」。
// 存储：~/.gyc/verify/evidence.json（原子写 + 跨进程文件锁），按会话/年龄裁剪。
import { mkdir, readFile, rename, writeFile } from "fs/promises"
import path from "path"
import { gycHome } from "@core/global/gyc-home"
import { logWarn } from "@core/observability/log-error"
import { createFileLock } from "../memory/file-lock"

export type VerificationKind = "lint" | "typecheck" | "build" | "format" | "test" | "other"

export interface VerificationEvent {
  /** 记录时间（epoch ms） */
  createdAt: number
  sessionID: string
  cwd: string
  command: string
  kind: VerificationKind
  /** 退出码；超时/被中断时为 null */
  exit: number | null
  /** 输出尾部摘要（错误通常在末尾） */
  outputSummary: string
}

export const MAX_EVIDENCE_AGE_DAYS = 30
export const MAX_EVENTS_PER_SESSION = 100
export const MAX_TOTAL_EVENTS = 1000
export const MAX_OUTPUT_SUMMARY_CHARS = 2000

const DAY_MS = 24 * 60 * 60 * 1000
const STORE_VERSION = 1
const SEGMENT_SPLIT = /\s*(?:&&|\|\||;|\n)\s*/
const SHELL_WRAPPERS = new Set(["sudo", "time", "command", "exec", "env"])
const RUNNERS = new Set(["bun", "npm", "pnpm", "yarn", "npx", "bunx", "uv", "poetry", "pipenv", "deno"])

function normalizeHead(token: string): string {
  return path
    .basename(token)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat)$/, "")
}

function classifyHead(head: string, rest: readonly string[]): VerificationKind {
  if (head === "tsc") return rest.includes("-b") ? "build" : "typecheck"
  if (head === "mypy" || head === "pyright") return "typecheck"
  if (head === "eslint" || head === "ruff" || head === "biome") return "lint"
  if (head === "prettier") return "format"
  if (head === "vitest" || head === "jest" || head === "pytest" || head === "mocha" || head === "ava") return "test"
  if (head === "vite" || head === "rollup" || head === "esbuild" || head === "webpack") return "build"
  return "other"
}

function classifyScript(script: string): VerificationKind {
  if (script === "test" || script === "tests" || script.startsWith("test:")) return "test"
  if (script === "build" || script.startsWith("build:")) return "build"
  if (script === "lint" || script.startsWith("lint:")) return "lint"
  if (script === "typecheck" || script === "type-check" || script === "tsc" || script === "check-types") return "typecheck"
  if (script === "format" || script === "fmt" || script === "prettier") return "format"
  return "other"
}

function classifyRunner(runner: string, rest: readonly string[]): VerificationKind {
  if (rest.length === 0) return "other"
  if (runner === "npx" || runner === "bunx") {
    return classifyHead(normalizeHead(rest[0]!), rest.slice(1))
  }
  if (runner === "uv" || runner === "poetry" || runner === "pipenv") {
    const idx = rest[0] === "run" ? 1 : 0
    const sub = rest[idx]
    return sub ? classifyHead(normalizeHead(sub), rest.slice(idx + 1)) : "other"
  }
  // bun / npm / pnpm / yarn / deno
  const script = rest[0] === "run" ? (rest[1] ?? "") : (rest[0] ?? "")
  return classifyScript(script.toLowerCase())
}

/**
 * 按「命令头」而非关键字分类，避免 `git commit -m "fix test"` 之类被误判为 test。
 * 逐段扫描（`cd x && bun test` 取含验证命令的段）。
 */
export function classifyVerificationCommand(command: string): VerificationKind {
  for (const raw of command.split(SEGMENT_SPLIT)) {
    const tokens = raw.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    while (tokens.length > 0 && SHELL_WRAPPERS.has(tokens[0]!)) tokens.shift()
    if (tokens.length === 0) continue
    const head = normalizeHead(tokens[0]!)
    const direct = classifyHead(head, tokens.slice(1))
    if (direct !== "other") return direct
    if (RUNNERS.has(head)) {
      const viaRunner = classifyRunner(head, tokens.slice(1))
      if (viaRunner !== "other") return viaRunner
    }
  }
  return "other"
}

export function isVerificationKind(kind: VerificationKind): boolean {
  return kind !== "other"
}

/** 保留输出尾部：错误与失败摘要通常在末尾。 */
export function summarizeVerificationOutput(output: string, max = MAX_OUTPUT_SUMMARY_CHARS): string {
  const text = (output ?? "").replace(/\r\n/g, "\n").trim()
  if (text.length <= max) return text
  return text.slice(text.length - max)
}

export function verificationStorePath(): string {
  return path.join(gycHome(), "verify", "evidence.json")
}

interface StoreShape {
  version: number
  events: VerificationEvent[]
}

function isEvent(value: unknown): value is VerificationEvent {
  if (value === null || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  return (
    typeof v.createdAt === "number" &&
    typeof v.sessionID === "string" &&
    typeof v.cwd === "string" &&
    typeof v.command === "string" &&
    typeof v.kind === "string" &&
    (v.exit === null || typeof v.exit === "number") &&
    typeof v.outputSummary === "string"
  )
}

async function readStore(): Promise<StoreShape> {
  try {
    const raw = await readFile(verificationStorePath(), "utf-8")
    const parsed = JSON.parse(raw) as Partial<StoreShape>
    if (parsed && Array.isArray(parsed.events)) {
      return { version: STORE_VERSION, events: parsed.events.filter(isEvent) }
    }
  } catch {
    // 文件不存在或损坏：视为空账本（证据账本永远不阻塞主流程）
  }
  return { version: STORE_VERSION, events: [] }
}

/** 按年龄与会话数裁剪，防止账本无界增长。 */
export function pruneVerificationEvents(
  events: readonly VerificationEvent[],
  now = Date.now(),
): VerificationEvent[] {
  const cutoff = now - MAX_EVIDENCE_AGE_DAYS * DAY_MS
  const fresh = events.filter((event) => event.createdAt >= cutoff)
  const bySession = new Map<string, VerificationEvent[]>()
  for (const event of fresh) {
    const list = bySession.get(event.sessionID)
    if (list) list.push(event)
    else bySession.set(event.sessionID, [event])
  }
  const kept: VerificationEvent[] = []
  for (const list of bySession.values()) {
    list.sort((a, b) => b.createdAt - a.createdAt)
    kept.push(...list.slice(0, MAX_EVENTS_PER_SESSION))
  }
  kept.sort((a, b) => b.createdAt - a.createdAt)
  return kept.slice(0, MAX_TOTAL_EVENTS)
}

export async function readVerificationEvidence(): Promise<VerificationEvent[]> {
  return (await readStore()).events
}

export interface RecordVerificationInput {
  sessionID: string
  cwd: string
  command: string
  exit: number | null
  output: string
  now?: number
}

/**
 * 记录一条验证证据。非验证类命令直接忽略；任何失败都被吞掉（绝不阻塞主流程）。
 */
export async function recordVerification(input: RecordVerificationInput): Promise<void> {
  const kind = classifyVerificationCommand(input.command)
  if (!isVerificationKind(kind)) return
  const event: VerificationEvent = {
    createdAt: input.now ?? Date.now(),
    sessionID: input.sessionID,
    cwd: input.cwd,
    command: input.command.trim(),
    kind,
    exit: input.exit,
    outputSummary: summarizeVerificationOutput(input.output),
  }
  const file = verificationStorePath()
  try {
    await mkdir(path.dirname(file), { recursive: true })
    const lock = createFileLock(file)
    await lock.withLock(async () => {
      const store = await readStore()
      const events = pruneVerificationEvents([...store.events, event])
      const tmp = `${file}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify({ version: STORE_VERSION, events }, null, 2), "utf-8")
      await rename(tmp, file)
    })
  } catch (error) {
    logWarn(
      "verify.evidence",
      `记录验证证据失败；已跳过: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
