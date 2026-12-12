import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { builtinMemoryProvider, conversationFromMessages, getMemoryProvider } from "./provider"

describe("conversationFromMessages", () => {
  test("提取可见文本并跳过 synthetic", () => {
    const messages = [
      { parts: [{ type: "text", text: "第一句" }, { type: "text", text: "合成", synthetic: true }] },
      { parts: [{ type: "tool", tool: "bash" }, { type: "text", text: "第二句" }] },
    ]
    const out = conversationFromMessages(messages)
    expect(out).toContain("第一句")
    expect(out).toContain("第二句")
    expect(out).not.toContain("合成")
  })

  test("忽略非法结构", () => {
    expect(conversationFromMessages([null, 1, "x", {}, { parts: "bad" }])).toBe("")
  })

  test("超长截取尾部 4000 字符", () => {
    const out = conversationFromMessages([{ parts: [{ type: "text", text: "a".repeat(5000) + "TAIL" }] }])
    expect(out.length).toBe(4000)
    expect(out.endsWith("TAIL")).toBe(true)
  })
})

describe("builtinMemoryProvider", () => {
  test("寒暄/斜杠命令不召回（无 I/O 直接返回 undefined）", async () => {
    expect(await Effect.runPromise(builtinMemoryProvider.prefetch("hi", "s1"))).toBeUndefined()
    expect(await Effect.runPromise(builtinMemoryProvider.prefetch("/status", "s1"))).toBeUndefined()
  })

  test("onPreCompress 把消息交给注入的 extract", async () => {
    const seen: string[] = []
    await Effect.runPromise(
      builtinMemoryProvider.onPreCompress({
        messages: [{ parts: [{ type: "text", text: "项目用 bun" }] }],
        extract: (conversation) =>
          Effect.sync(() => {
            seen.push(conversation)
            return 1
          }),
      }),
    )
    expect(seen.length).toBe(1)
    expect(seen[0]).toContain("项目用 bun")
  })

  test("onPreCompress 空消息不调用 extract", async () => {
    let called = 0
    await Effect.runPromise(
      builtinMemoryProvider.onPreCompress({
        messages: [],
        extract: () =>
          Effect.sync(() => {
            called++
            return 1
          }),
      }),
    )
    expect(called).toBe(0)
  })

  test("onDelegation 短结果不沉淀、长结果沉淀", async () => {
    const seen: string[] = []
    const extract = (conversation: string) =>
      Effect.sync(() => {
        seen.push(conversation)
        return 1
      })

    await Effect.runPromise(builtinMemoryProvider.onDelegation({ task: "t", result: "ok", extract }))
    expect(seen.length).toBe(0)

    await Effect.runPromise(
      builtinMemoryProvider.onDelegation({ task: "调研", result: "结".repeat(300), extract }),
    )
    expect(seen.length).toBe(1)
    expect(seen[0]).toContain("任务：调研")
  })

  test("getMemoryProvider 默认返回内置实现", () => {
    expect(getMemoryProvider().name).toBe("builtin")
  })
})
