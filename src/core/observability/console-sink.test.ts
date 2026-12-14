import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { installConsoleLogSink } from "./console-sink"

const withFile = async (run: (file: string) => Promise<void>) => {
  const dir = mkdtempSync(path.join(tmpdir(), "gyc-console-"))
  const file = path.join(dir, "gyccode.log")
  try {
    await run(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 背景（2026-12-14）：logWarn/logError 走 console.warn/error，TUI worker 与
// OpenTUI 共用终端，裸输出会糊在渲染层上。这里钉住「装完之后终端不再被写」。
describe("installConsoleLogSink", () => {
  test("console.warn/error 落盘到日志文件", async () => {
    await withFile(async (file) => {
      const uninstall = installConsoleLogSink(file)
      try {
        console.warn("[prompt-injection.model-input]", "检测到提示注入模式", { matched: ["jailbreak-keyword"] })
        console.error("boom")
        // 等串行队列落盘
        await new Promise((resolve) => setTimeout(resolve, 50))
        const content = readFileSync(file, "utf8")
        expect(content).toContain("[prompt-injection.model-input] 检测到提示注入模式")
        expect(content).toContain("jailbreak-keyword")
        expect(content).toContain("boom")
        expect(content).toContain('"level":"Warn"')
        expect(content).toContain('"level":"Error"')
      } finally {
        uninstall()
      }
    })
  })

  test("redirectStreams 时 process.stdout/stderr 直写也落盘（worker 专用）", async () => {
    await withFile(async (file) => {
      const uninstall = installConsoleLogSink(file, { run: "worker", redirectStreams: true })
      try {
        process.stdout.write("[core.models-dev] Failed to fetch models.dev\n")
        process.stderr.write("stderr 直写\n")
        await new Promise((resolve) => setTimeout(resolve, 50))
        const content = readFileSync(file, "utf8")
        expect(content).toContain("Failed to fetch models.dev")
        expect(content).toContain("stderr 直写")
        expect(content).toContain('"run":"worker"')
      } finally {
        uninstall()
      }
    })
  })

  test("卸载后恢复原生 console，不再写文件", async () => {
    await withFile(async (file) => {
      const originalWarn = console.warn
      const uninstall = installConsoleLogSink(file)
      uninstall()
      expect(console.warn).toBe(originalWarn)
      // 卸载后即使调用也不会产生新行（文件可能尚不存在）
      console.warn = () => {}
      try {
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(() => readFileSync(file, "utf8")).toThrow()
      } finally {
        console.warn = originalWarn
      }
    })
  })
})
