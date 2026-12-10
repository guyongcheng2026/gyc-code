import { test, expect } from "bun:test"
import { DEFAULT_THEMES, generateSubtleSyntax, generateSyntax, resolveTheme } from "./index"
import { SyntaxStyle } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { render } from "@opentui/solid"

// 回归：0.9.17 起 SyntaxStyle.fromTheme 的属主参数为必填，传 undefined 会在
// 主题 context 初始化拿到 syntax() 时抛 "requires an explicit resource owner"，
// 整个 TUI 富渲染链路（markdown / diff / prompt 高亮）瘫痪。
// 属主必须是渲染器自己的 scene：与目标 scene 不同 Context 时 setSyntaxStyle
// 抛 "owner mismatch"，markdown 高亮路径失效。
test("generateSyntax/generateSubtleSyntax 绑定渲染器 scene 后可驱动 markdown", async () => {
  const theme = resolveTheme(DEFAULT_THEMES.gyccode!, "dark")
  const setup = await createTestRenderer({ width: 80, height: 12 })
  const syntax = generateSyntax(theme, setup.renderer.nativeScene)
  const subtle = generateSubtleSyntax(theme, setup.renderer.nativeScene)
  expect(syntax).toBeInstanceOf(SyntaxStyle)
  expect(subtle).toBeInstanceOf(SyntaxStyle)
  await render(
    () => <box><markdown content={"# 标题\n\n**粗体** 与 `代码`"} syntaxStyle={syntax} /></box>,
    setup.renderer,
  )
  await setup.flush()
  expect(setup.captureCharFrame()).toContain("标题")
  await setup.dispose()
}, 30_000)