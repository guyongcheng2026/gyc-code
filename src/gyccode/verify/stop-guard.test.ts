import { describe, expect, test } from "bun:test"
import type { VerificationEvent } from "./evidence"
import {
  buildVerificationNudge,
  extractChangedPaths,
  isNonCodePath,
  shouldNudgeVerification,
  verifyOnStopEnabled,
  type ChangedPath,
  type ToolPartLike,
} from "./stop-guard"

const evidenceAt = (createdAt: number, kind: VerificationEvent["kind"] = "test"): VerificationEvent => ({
  createdAt,
  sessionID: "s1",
  cwd: "/w",
  command: "bun test",
  kind,
  exit: 0,
  outputSummary: "",
})

describe("isNonCodePath", () => {
  test("文档/数据扩展名视为非代码", () => {
    expect(isNonCodePath("README.md")).toBe(true)
    expect(isNonCodePath("notes.txt")).toBe(true)
    expect(isNonCodePath("data.csv")).toBe(true)
    expect(isNonCodePath("app.log")).toBe(true)
  })

  test("代码扩展名视为代码", () => {
    expect(isNonCodePath("src/a.ts")).toBe(false)
    expect(isNonCodePath("main.py")).toBe(false)
    expect(isNonCodePath("x.go")).toBe(false)
  })

  test("无扩展名的约定文件视为非代码", () => {
    expect(isNonCodePath("LICENSE")).toBe(true)
    expect(isNonCodePath("CHANGELOG")).toBe(true)
    expect(isNonCodePath("Makefile")).toBe(false)
  })
})

describe("shouldNudgeVerification", () => {
  test("只改文档 → 不追问", () => {
    const changed: ChangedPath[] = [{ path: "README.md", at: 100 }]
    expect(shouldNudgeVerification({ changedPaths: changed, evidence: [] })).toEqual({
      nudge: false,
      reason: "no-code-change",
    })
  })

  test("改代码且无证据 → 追问", () => {
    const changed: ChangedPath[] = [{ path: "src/a.ts", at: 100 }]
    const decision = shouldNudgeVerification({ changedPaths: changed, evidence: [] })
    expect(decision.nudge).toBe(true)
    expect(decision.files).toEqual(["src/a.ts"])
    expect(decision.latestEditAt).toBe(100)
  })

  test("编辑后有新鲜证据 → 不追问", () => {
    const changed: ChangedPath[] = [{ path: "src/a.ts", at: 100 }]
    const decision = shouldNudgeVerification({ changedPaths: changed, evidence: [evidenceAt(200)] })
    expect(decision).toEqual({ nudge: false, reason: "fresh-evidence" })
  })

  test("证据早于编辑 → 仍追问", () => {
    const changed: ChangedPath[] = [{ path: "src/a.ts", at: 300 }]
    const decision = shouldNudgeVerification({ changedPaths: changed, evidence: [evidenceAt(200)] })
    expect(decision.nudge).toBe(true)
  })

  test("文件去重且截断到 8 个", () => {
    const changed: ChangedPath[] = Array.from({ length: 12 }, (_, i) => ({ path: `src/f${i}.ts`, at: 100 }))
    const decision = shouldNudgeVerification({ changedPaths: changed, evidence: [] })
    expect(decision.files?.length).toBe(8)
  })
})

describe("buildVerificationNudge", () => {
  test("包含文件列表与建议命令", () => {
    const text = buildVerificationNudge(["src/a.ts", "src/b.ts"])
    expect(text).toContain("src/a.ts")
    expect(text).toContain("src/b.ts")
    expect(text).toContain("bun run typecheck")
  })
})

describe("extractChangedPaths", () => {
  test("edit / write 取 filePath", () => {
    const parts: ToolPartLike[] = [
      { type: "tool", tool: "edit", state: { input: { filePath: "/w/a.ts" }, time: { start: 1, end: 5 } } },
      { type: "tool", tool: "write", state: { input: { filePath: "/w/b.ts" }, time: { start: 2, end: 6 } } },
    ]
    expect(extractChangedPaths(parts)).toEqual([
      { path: "/w/a.ts", at: 5 },
      { path: "/w/b.ts", at: 6 },
    ])
  })

  test("apply_patch 解析 *** Add/Update/Delete File", () => {
    const patchText = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@",
      "-old",
      "+new",
      "*** Add File: src/b.ts",
      "+hello",
      "*** Delete File: src/c.ts",
      "*** End Patch",
    ].join("\n")
    const parts: ToolPartLike[] = [
      { type: "tool", tool: "apply_patch", state: { input: { patchText }, time: { start: 1, end: 9 } } },
    ]
    expect(extractChangedPaths(parts).map((c) => c.path)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"])
  })

  test("忽略非工具 part 与无输入的 part", () => {
    const parts: ToolPartLike[] = [{ type: "text" }, { type: "tool", tool: "edit" }]
    expect(extractChangedPaths(parts)).toEqual([])
  })
})

describe("verifyOnStopEnabled", () => {
  test("显式开关优先", () => {
    expect(verifyOnStopEnabled(true, false)).toBe(true)
    expect(verifyOnStopEnabled(false, true)).toBe(false)
  })

  test("auto / 未配置 → 仅主会话开启", () => {
    expect(verifyOnStopEnabled("auto", true)).toBe(true)
    expect(verifyOnStopEnabled("auto", false)).toBe(false)
    expect(verifyOnStopEnabled(undefined, true)).toBe(true)
    expect(verifyOnStopEnabled(undefined, false)).toBe(false)
  })
})
