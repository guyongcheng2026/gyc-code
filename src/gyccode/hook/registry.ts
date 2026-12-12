// hook 注册/匹配职责由 config.hooks + Hook.Service（service.ts）承担。
// 本模块仅保留纯函数供 UI 展示过滤；原 HookRegistry（无加载入口的空壳）已移除。
import type { HookConfig, HookEvent } from "./types"

/** 过滤指定事件（可选按工具名 matcher）的 hook 配置。 */
export function filterHooks(
  hooks: readonly HookConfig[],
  event: HookEvent,
  toolName?: string,
): HookConfig[] {
  return hooks.filter(
    (hook) => hook.event === event && (!toolName || !hook.matcher || new RegExp(hook.matcher).test(toolName)),
  )
}
