import { expect, test } from "bun:test"
import { resetTruncationDecisions, toModelMessages } from "./message-v2"

// 回归：工具结果里带图片时，openai 兼容类 provider（不支持 tool-result 媒体）
// 会把图片挪到独立消息。此时 extractedMedia 非空、droppedMedia 为空，
// 旧实现无条件构造 `droppedMedia[0]!.mime` 模板串 → undefined.mime 抛 TypeError，
// 整个请求 500，表现为「发送提示词失败 Unexpected server error」。
type TestWithParts = Parameters<typeof toModelMessages>[0]
type TestModel = Parameters<typeof toModelMessages>[1]
type TestModelMsg = Awaited<ReturnType<typeof toModelMessages>>[number]

const compatibleModel = {
  providerID: "sensenova",
  id: "glm-5.2",
  api: { npm: "@ai-sdk/openai-compatible", id: "glm-5.2" },
} as unknown as TestModel

const imageAttachment = {
  type: "file",
  mime: "image/png",
  url: "data:image/png;base64,iVBORw0KGgo=",
}

function toolPartWithImage(callID: string) {
  return {
    type: "tool",
    callID,
    tool: "read",
    state: {
      status: "completed",
      input: {},
      output: "Image read successfully",
      title: "t",
      metadata: {},
      time: { start: 0, end: 1 },
      attachments: [imageAttachment],
    },
  }
}

function messages(parts: ReturnType<typeof toolPartWithImage>[]): TestWithParts {
  return [
    {
      info: { id: "u1", role: "user", providerID: "sensenova", modelID: "glm-5.2" },
      parts: [{ type: "text", text: "read the image" }],
    },
    {
      info: { id: "a1", role: "assistant", providerID: "sensenova", modelID: "glm-5.2" },
      parts,
    },
  ] as unknown as TestWithParts
}

function toolResultText(msgs: TestModelMsg[], callID: string): string {
  for (const m of msgs) {
    if (m.role !== "tool") continue
    for (const p of m.content ?? []) {
      if (p.type === "tool-result" && p.toolCallId === callID && p.output?.type === "text") return p.output.value
    }
  }
  return ""
}

test("回归：工具结果含图片 + provider 不支持 tool-result 媒体时，不再抛 undefined.mime", async () => {
  resetTruncationDecisions()
  const msgs = await toModelMessages(messages([toolPartWithImage("call_1")]), compatibleModel)
  // 不崩溃，且工具结果里带上了媒体处置说明（未丢弃 → 说明挪到独立消息）
  const text = toolResultText(msgs, "call_1")
  expect(text).toContain("media_notice")
  expect(text).not.toContain("undefined")
})

function countFileParts(msgs: TestModelMsg[]): number {
  let count = 0
  for (const m of msgs) {
    const content = m.content
    if (!Array.isArray(content)) continue
    for (const p of content) {
      if (typeof p !== "object" || p === null) continue
      if ("type" in p && (p as { type?: string }).type === "file") count += 1
    }
  }
  return count
}

test("回归：图片被挪到独立 user 消息（模型能接收该媒体类型时）", async () => {
  resetTruncationDecisions()
  const msgs = await toModelMessages(messages([toolPartWithImage("call_2")]), compatibleModel)
  expect(countFileParts(msgs)).toBe(1)
})

test("回归：模型完全不支持该媒体类型时，说明文案带出具体 mime 且不出现 undefined", async () => {
  resetTruncationDecisions()
  // gpt-3.5-turbo 属于纯文本模型 → 媒体被丢弃，droppedMedia 非空
  const textOnlyModel = {
    providerID: "openai",
    id: "gpt-3.5-turbo",
    api: { npm: "@ai-sdk/openai-compatible", id: "gpt-3.5-turbo" },
  } as unknown as TestModel
  const msgs = await toModelMessages(messages([toolPartWithImage("call_3")]), textOnlyModel)
  const text = toolResultText(msgs, "call_3")
  expect(text).toContain("media_notice")
  expect(text).toContain("image/png")
  expect(text).not.toContain("undefined")
})
