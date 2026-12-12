import { describe, expect, test } from "bun:test"
import { decideAsyncWithFallback, decideWithFallback } from "./decision"

describe("decideWithFallback", () => {
  test("无扩展 → 核心决策", () => {
    const out = decideWithFallback({ core: () => "core" })
    expect(out.value).toBe("core")
    expect(out.source).toBe("core")
  })

  test("扩展返回建议 → 采纳", () => {
    const out = decideWithFallback({ core: () => "core", extension: () => "ext" })
    expect(out.value).toBe("ext")
    expect(out.source).toBe("extension")
  })

  test("扩展返回 undefined → 核心决策", () => {
    const out = decideWithFallback({ core: () => "core", extension: () => undefined })
    expect(out.value).toBe("core")
    expect(out.source).toBe("core")
  })

  test("扩展抛错 → 回退核心并记录错误（扩展永不成为单点故障）", () => {
    const out = decideWithFallback({
      core: () => "core",
      extension: () => {
        throw new Error("boom")
      },
    })
    expect(out.value).toBe("core")
    expect(out.source).toBe("core")
    expect(out.error).toBe("boom")
  })
})

describe("decideAsyncWithFallback", () => {
  test("异步扩展生效与回退", async () => {
    expect((await decideAsyncWithFallback({ core: async () => "core", extension: async () => "ext" })).source).toBe("extension")
    expect((await decideAsyncWithFallback({ core: async () => "core" })).source).toBe("core")
    const failed = await decideAsyncWithFallback({
      core: async () => "core",
      extension: async () => {
        throw new Error("bad")
      },
    })
    expect(failed.value).toBe("core")
    expect(failed.error).toBe("bad")
  })
})
