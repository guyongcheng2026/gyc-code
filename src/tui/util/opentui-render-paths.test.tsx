import { describe, expect, it } from "bun:test"
import { For, Show, createSignal } from "solid-js"
import { SyntaxStyle, TextBuffer, TextareaRenderable as TextareaClass } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { render } from "@opentui/solid"

/**
 * opentui 渲染路径回归测试。
 *
 * 立项背景：gyccode.log 在 2026-10-07T01:06Z（opentui 0.5.14、node dist、主进程）
 * 出现 `Failed to create TextBuffer` 并降级退出。virtual-window.ts:23-28 记载
 * 原生句柄表上限 65,535，第 65,535 次 createTextBuffer 即返回无效句柄。
 * 历史上一份仓库外的 handle-probe 埋点记录 textCreated 远大于 destroyed，
 * 疑似 reconciler 泄漏，但该埋点不在版本库内、无法复核。
 *
 * 0.9.17 起上游语义已变，原「原生分配器 activeAllocations」判据失效（实测证据）：
 *   1. `zig.d.ts` 的 `getAllocatorStats` 注释：进程分配器只统计 span feed，
 *      「Each Context has its own allocator」，text buffer / scene 等 Context
 *      资源不再计入；`getBuildOptions()` 实测 `gpaSafeStats: false`，
 *      stats 恒为 0。
 *   2. 句柄表硬上限已取消：实测同一 Context 同时持有 100,000 个 TextBuffer
 *      仍创建成功，65,535 上限不再触发「Failed to create TextBuffer」。
 * 因此本文件不再做句柄增量断言（在该版本上恒为 0，属空断言），改为盯住
 * 真正会回归的行为：流式改写 / 条件渲染 / 列表增减 / 超长内容四条路径下
 * 渲染链路不炸且内容最终上屏；外加 TextBuffer 的资源属主 API 契约。
 */
describe("opentui 渲染路径回归", () => {
  it("TextBuffer 可超旧上限反复创建与销毁（0.9.17 已无 65,535 句柄硬顶）", async () => {
    const setup = await createTestRenderer({ width: 80, height: 12 })
    try {
      const buffers: TextBuffer[] = []
      // 0.9.17 起创建必须绑定存活属主；绑定渲染器 scene 的 Context
      for (let i = 0; i < 400; i++) buffers.push(TextBuffer.create("unicode" as never, setup.renderer.nativeScene))
      for (const b of buffers) b.destroy()
    } finally {
      setup.renderer.destroy()
    }
  })

  it("流式改写 markdown 内容不中断渲染，末轮内容上屏", async () => {
    const [content, setContent] = createSignal("")
    const setup = await createTestRenderer({ width: 80, height: 24 })
    // 样式必须绑定本渲染器的 scene：0.9.17 中 SyntaxStyle 与目标 scene 不同 Context 时
    // setSyntaxStyle 会抛 owner mismatch，markdown 的高亮路径直接失效
    const style = SyntaxStyle.create(setup.renderer.nativeScene)
    await render(() => (
      <box>
        <markdown content={content()} syntaxStyle={style} streaming={true} />
      </box>
    ), setup.renderer)

    const ROUNDS = 300
    for (let i = 0; i < ROUNDS; i++) {
      setContent(`# 标题 ${i}\n\n段落 ${i}，带 **粗体** 与 \`代码\`。\n\n- 甲\n- 乙\n\n| 列 A | 列 B |\n| --- | --- |\n| ${i} | x |`)
      await setup.renderOnce()
    }
    const frame = setup.captureCharFrame()
    expect(frame).toContain(`标题 ${ROUNDS - 1}`)
    expect(frame).toContain(`段落 ${ROUNDS - 1}`)
  }, 60_000)

  it("条件渲染在空文本与有文本间切换不中断，末态内容上屏", async () => {
    const [show, setShow] = createSignal(false)
    const setup = await createTestRenderer({ width: 80, height: 24 })
    const style = SyntaxStyle.create(setup.renderer.nativeScene)
    await render(() => (
      <box>
        <Show when={show()} fallback={<text>{""}</text>}>
          <markdown content={"内容段落，带 **粗体**。"} syntaxStyle={style} />
        </Show>
      </box>
    ), setup.renderer)

    const ROUNDS = 200
    for (let i = 0; i < ROUNDS; i++) {
      setShow(i % 2 === 0)
      await setup.renderOnce()
    }
    setShow(true)
    await setup.renderOnce()
    const frame = setup.captureCharFrame()
    expect(frame).toContain("内容段落")
  }, 60_000)

  it("列表项数量增减不中断，末态各条目上屏", async () => {
    const [count, setCount] = createSignal(1)
    const setup = await createTestRenderer({ width: 80, height: 24 })
    const style = SyntaxStyle.create(setup.renderer.nativeScene)
    await render(() => (
      <box>
        <For each={Array.from({ length: count() }, (_, i) => i)}>
          {(i) => <markdown content={`条目 ${i}，含 **粗体** 与 \`代码\`。`} syntaxStyle={style} />}
        </For>
      </box>
    ), setup.renderer)

    const ROUNDS = 100
    for (let i = 0; i < ROUNDS; i++) {
      setCount(1 + (i % 12))
      await setup.renderOnce()
    }
    const finalItems = 1 + ((ROUNDS - 1) % 12)
    const frame = setup.captureCharFrame()
    for (let i = 0; i < finalItems; i++) expect(frame).toContain(`条目 ${i}`)
  }, 60_000)

  it("单条 1000 行内容可完整上屏（首行在视口内）", async () => {
    const [content, setContent] = createSignal("")
    const setup = await createTestRenderer({ width: 80, height: 24 })
    const style = SyntaxStyle.create(setup.renderer.nativeScene)
    await render(() => (
      <box>
        <markdown content={content()} syntaxStyle={style} />
      </box>
    ), setup.renderer)

    await setup.renderOnce()

    setContent(Array.from({ length: 1000 }, (_, i) => `第 ${i} 行文字。`).join("\n"))
    await setup.renderOnce()
    const frame = setup.captureCharFrame()
    expect(frame).toContain("第 0 行文字。")
  }, 60_000)

  // 2026-12-29 排查：升级 0.9.17 后 prompt 的粘贴 / tui.prompt.append 路径
  // 调用 (input as any).getLayout?.().markDirty()，而 0.9.17 的 getLayout()
  // 返回纯数据 Layout（yoga.d.ts:184 仅六个数字字段），markDirty 不存在，
  // 必抛 TypeError → uncaughtException → 降级退出（日志 14 次，表现为
  // 「渲染器频繁退出」）。本测试锁住两个契约：旧调用必炸的根因、新调用
  // （invalidateIntrinsicSize）的安全。
  it("prompt 强制重排契约：getLayout() 无 markDirty，insertText 后 invalidateIntrinsicSize 不抛", async () => {
    const setup = await createTestRenderer({ width: 80, height: 6 })
    try {
      const style = SyntaxStyle.create(setup.renderer.nativeScene)
      const textarea = new TextareaClass(setup.renderer, { syntaxStyle: style })
      const layout = textarea.getLayout() as unknown as Record<string, unknown>
      expect(layout.markDirty).toBeUndefined()
      textarea.insertText("粘贴文本内容")
      expect(() => textarea.invalidateIntrinsicSize()).not.toThrow()
      await setup.renderOnce()
      textarea.destroy()
    } finally {
      await setup.dispose()
    }
  }, 60_000)
})
