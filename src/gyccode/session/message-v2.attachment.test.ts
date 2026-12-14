import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { resetTruncationDecisions, toModelMessages } from "./message-v2"

// 回归背景（2026-12-14）：会话里的附件 url 可能是本地绝对路径（粘贴图片经
// image/image.ts 归一化后落盘，url = C:\...\.local\share\gyccode\attachment\<hash>.png）
// 或 file:// URL（@ 引用文件、浏览器截图）。旧实现把它们原样交给 provider，
// @ai-sdk/provider-utils 的 validateDownloadUrl 只认 data:/http(s)，直接抛
// `URL scheme must be http, https, or data, got c:`，整轮请求失败、会话中断。
// 下面钉住「绝不把非 data/http(s) 的地址送进模型消息」这条底线。

type TestWithParts = Parameters<typeof toModelMessages>[0]
type TestModel = Parameters<typeof toModelMessages>[1]

const model = {
  providerID: "test-provider",
  id: "test-model",
  api: { npm: "@ai-sdk/openai", id: "test-api" },
} as unknown as TestModel

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
)

const dir = mkdtempSync(path.join(tmpdir(), "gyc-attachment-"))
const existing = path.join(dir, "shot.png")
writeFileSync(existing, PNG)
const missing = path.join(dir, "gone.png")

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const userWithFiles = (files: ReadonlyArray<{ url: string; mime: string; filename?: string }>): TestWithParts =>
  [
    {
      info: { id: "u1", role: "user", providerID: "test-provider", modelID: "test-model" },
      parts: [{ type: "text", text: "看这张图" }, ...files.map((file) => ({ type: "file", ...file }))],
    },
  ] as unknown as TestWithParts

const run = async (messages: TestWithParts) => {
  resetTruncationDecisions()
  return JSON.stringify(await toModelMessages(messages, model, {}))
}

/** 抽出所有 url 字段，逐个校验协议——provider 只接受 data:/http(s)。 */
const urls = (json: string): string[] => [...json.matchAll(/"url":"([^"]*)"/g)].map((m) => m[1] ?? "")

const expectOnlyAllowedSchemes = (json: string) => {
  for (const url of urls(json)) {
    expect(url.startsWith("data:") || /^https?:\/\//.test(url)).toBe(true)
  }
}

describe("附件 url 归一化：绝不把本地路径当 URL 交给 provider", () => {
  test("Windows 绝对路径读得到时转成 data URL", async () => {
    const json = await run(userWithFiles([{ url: existing, mime: "image/png", filename: "shot.png" }]))
    expect(json).toContain("data:image/png;base64,")
    // 关键回归点：url 字段只允许 data:/http(s)，本地路径一旦透传，
    // provider 会按 URL 解析并抛 `URL scheme must be http, https, or data, got c:`
    expectOnlyAllowedSchemes(json)
    expect(json).not.toContain(dir.replaceAll("\\", "\\\\"))
  })

  test("file:// URL 同样转成 data URL", async () => {
    const json = await run(userWithFiles([{ url: pathToFileURL(existing).href, mime: "image/png" }]))
    expect(json).toContain("data:image/png;base64,")
    expectOnlyAllowedSchemes(json)
    expect(json).not.toContain("file://")
  })

  test("文件已不存在时降级为说明文字，不抛错、不残留文件部件", async () => {
    const json = await run(userWithFiles([{ url: missing, mime: "image/png", filename: "gone.png" }]))
    expect(json).toContain("attachment-unavailable")
    // 正文保留，模型知道用户说了什么
    expect(json).toContain("看这张图")
    // 关键回归点：失败路径不再把 url 原样透传（说明文字里带文件名是刻意的）
    expectOnlyAllowedSchemes(json)
    expect(json).not.toContain('"type":"file"')
    expect(json).not.toContain(dir.replaceAll("\\", "\\\\"))
  })

  test("data: 与 http(s) 原样透传，不读盘", async () => {
    const dataUrl = `data:image/png;base64,${PNG.toString("base64")}`
    const json = await run(
      userWithFiles([
        { url: dataUrl, mime: "image/png" },
        { url: "https://example.com/a.png", mime: "image/png" },
      ]),
    )
    expect(json).toContain("data:image/png;base64,")
    expect(json).toContain("https://example.com/a.png")
  })

  test("工具结果附件读不到时丢弃并说明，不再让整轮请求失败", async () => {
    const messages = [
      {
        info: { id: "a1", role: "assistant", providerID: "test-provider", modelID: "test-model" },
        parts: [
          {
            type: "tool",
            callID: "call_1",
            tool: "read",
            state: {
              status: "completed",
              input: {},
              output: "binary",
              title: "t",
              metadata: {},
              time: { start: 0, end: 1 },
              attachments: [{ type: "file", mime: "image/png", url: missing, filename: "gone.png" }],
            },
          },
        ],
      },
    ] as unknown as TestWithParts
    resetTruncationDecisions()
    const json = JSON.stringify(await toModelMessages(messages, model, {}))
    expect(json).toContain("attachment-unavailable")
    expectOnlyAllowedSchemes(json)
    expect(json).not.toContain('"type":"file"')
    expect(json).not.toContain(dir.replaceAll("\\", "\\\\"))
  })
})
