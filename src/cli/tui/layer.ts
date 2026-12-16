import { Global } from "@gyccode/core/global"
import { AppNodeBuilder } from "@gyccode/core/effect/app-node-builder"
import { Effect, Layer } from "effect"
import { logWarn } from "@core/observability/log-error"
import type { TuiInput } from "@gyccode/tui"

const TuiLayer = Layer.mergeAll(
  AppNodeBuilder.build(Global.node),
  // Add any other required layers here
)

/**
 * opentui 平台原生包可用性探测。必须用动态 import 而非 require.resolve：
 * 平台包 exports 只声明 bun/import 条件（无 node/require 条件），Node 的
 * require 解析会误报缺失，导致 win/mac 上把可用 TUI 误降级。
 * 只探测包是否存在：鸿蒙 PC 等无对应平台构建的环境返回 false，
 * dll 残缺等运行时故障仍由 app.tsx 的 createCliRenderer catch 降级兜底。
 */
async function opentuiPlatformPkgAvailable(): Promise<boolean> {
  try {
    await import(`@opentui/core-${process.platform}-${process.arch}`)
    return true
  } catch {
    return false
  }
}

export function run(input: TuiInput): import("effect").Effect.Effect<unknown, unknown, never> {
  return Effect.promise(async () => {
    // GYC_TUI_BACKEND=opentui 为显式选择：不静默降级，让加载错误直接暴露
    if (process.env.GYC_TUI_BACKEND === "opentui" || (await opentuiPlatformPkgAvailable())) {
      const { run: runTui } = await import("@gyccode/tui")
      return await Effect.runPromise(runTui(input).pipe(Effect.provide(TuiLayer)))
    }
    // opentui 平台包缺失（如鸿蒙 PC）：自动走纯 JS fallback 会话视图，
    // 与 app.tsx 显式 fallback 分支（app.tsx:316-323）同形态
    logWarn("tui", "backend degraded to fallback: opentui platform native package unavailable")
    const { runFallbackApp } = await import("@gyccode/tui/fallback/run-app")
    await runFallbackApp({
      transport:
        input.events && input.fetch
          ? { url: input.url, fetch: input.fetch, headers: input.headers, events: input.events }
          : undefined,
      directory: input.directory,
    })
    return undefined
  })
}
