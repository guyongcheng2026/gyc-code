import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import {
  classifyVerificationCommand,
  MAX_EVENTS_PER_SESSION,
  pruneVerificationEvents,
  readVerificationEvidence,
  recordVerification,
  summarizeVerificationOutput,
  type VerificationEvent,
} from "./evidence"

describe("classifyVerificationCommand", () => {
  test("识别直接命令头", () => {
    expect(classifyVerificationCommand("tsc --noEmit")).toBe("typecheck")
    expect(classifyVerificationCommand("mypy src")).toBe("typecheck")
    expect(classifyVerificationCommand("eslint src")).toBe("lint")
    expect(classifyVerificationCommand("ruff check .")).toBe("lint")
    expect(classifyVerificationCommand("prettier --check .")).toBe("format")
    expect(classifyVerificationCommand("vitest run")).toBe("test")
    expect(classifyVerificationCommand("pytest -q")).toBe("test")
    expect(classifyVerificationCommand("vite build")).toBe("build")
  })

  test("tsc -b 视为 build，普通 tsc 视为 typecheck", () => {
    expect(classifyVerificationCommand("tsc -b")).toBe("build")
    expect(classifyVerificationCommand("tsc")).toBe("typecheck")
  })

  test("识别包管理器脚本", () => {
    expect(classifyVerificationCommand("bun test")).toBe("test")
    expect(classifyVerificationCommand("bun run build")).toBe("build")
    expect(classifyVerificationCommand("npm run typecheck")).toBe("typecheck")
    expect(classifyVerificationCommand("pnpm run lint")).toBe("lint")
    expect(classifyVerificationCommand("yarn format")).toBe("format")
  })

  test("识别 npx / uv run 包装", () => {
    expect(classifyVerificationCommand("npx vitest run")).toBe("test")
    expect(classifyVerificationCommand("uv run pytest")).toBe("test")
  })

  test("cd 前缀段不影响判定", () => {
    expect(classifyVerificationCommand("cd src && bun test")).toBe("test")
  })

  test("非验证命令不误判（含 test 字样）", () => {
    expect(classifyVerificationCommand('git commit -m "fix test"')).toBe("other")
    expect(classifyVerificationCommand('echo "run test"')).toBe("other")
    expect(classifyVerificationCommand("ls -la")).toBe("other")
    expect(classifyVerificationCommand("")).toBe("other")
  })
})

describe("summarizeVerificationOutput", () => {
  test("短输出原样返回", () => {
    expect(summarizeVerificationOutput("ok")).toBe("ok")
  })

  test("超长保留尾部", () => {
    const out = summarizeVerificationOutput("a".repeat(3000) + "TAIL", 100)
    expect(out.length).toBe(100)
    expect(out.endsWith("TAIL")).toBe(true)
  })

  test("统一换行符", () => {
    expect(summarizeVerificationOutput("a\r\nb")).toBe("a\nb")
  })
})

describe("pruneVerificationEvents", () => {
  const mk = (sessionID: string, createdAt: number): VerificationEvent => ({
    createdAt,
    sessionID,
    cwd: "/w",
    command: "bun test",
    kind: "test",
    exit: 0,
    outputSummary: "",
  })

  test("丢弃超过 30 天的证据", () => {
    const now = Date.now()
    const old = now - 31 * 24 * 60 * 60 * 1000
    const kept = pruneVerificationEvents([mk("s1", old), mk("s1", now)], now)
    expect(kept.length).toBe(1)
    expect(kept[0]!.createdAt).toBe(now)
  })

  test("每会话保留最新 N 条", () => {
    const now = Date.now()
    const events = Array.from({ length: MAX_EVENTS_PER_SESSION + 20 }, (_, i) => mk("s1", now - i))
    const kept = pruneVerificationEvents(events, now)
    expect(kept.length).toBe(MAX_EVENTS_PER_SESSION)
  })
})

describe("recordVerification / readVerificationEvidence", () => {
  const prevHome = process.env.GYCCODE_MEMORY_HOME
  let home = ""

  beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "gyc-verify-"))
    process.env.GYCCODE_MEMORY_HOME = home
  })

  afterAll(async () => {
    if (prevHome === undefined) delete process.env.GYCCODE_MEMORY_HOME
    else process.env.GYCCODE_MEMORY_HOME = prevHome
    await rm(home, { recursive: true, force: true })
  })

  test("记录验证命令并读回", async () => {
    await recordVerification({
      sessionID: "s1",
      cwd: home,
      command: "bun test",
      exit: 0,
      output: "3 pass",
    })
    const events = await readVerificationEvidence()
    expect(events.length).toBe(1)
    expect(events[0]!.kind).toBe("test")
    expect(events[0]!.exit).toBe(0)
  })

  test("非验证命令不落盘", async () => {
    const before = (await readVerificationEvidence()).length
    await recordVerification({ sessionID: "s1", cwd: home, command: "ls -la", exit: 0, output: "" })
    expect((await readVerificationEvidence()).length).toBe(before)
  })
})
