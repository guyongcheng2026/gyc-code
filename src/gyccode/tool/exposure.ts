// 工具暴露分层（对齐 pi 的 extensions tool exposure 分层）。
//
// 目的：未暴露的工具不进 request.tools → tools 段字节更小更稳定 →
// 缓存断点（打在 tools 末项）更靠后，前缀命中更多；被检索命中的 deferred 工具
// 再按需临时加入（pi 的 tool_search 命中即注入）。
//
// 五层语义：
//   direct      —— 始终暴露给模型（默认）
//   model-only  —— 暴露给模型，但不进入 tool_search 语料
//   codemode    —— 只暴露给 codemode 脚本，不直接给模型
//   deferred    —— 默认不暴露；被 tool_search 命中后临时注入
//   hidden      —— 完全不暴露（内部工具）
//
// 默认全为 direct —— 分层机制就位但行为与改造前完全一致，为后续灰度留出开关。
export type ToolExposure = "direct" | "model-only" | "codemode" | "deferred" | "hidden"

export const ALL_TOOL_EXPOSURES: readonly ToolExposure[] = [
  "direct",
  "model-only",
  "codemode",
  "deferred",
  "hidden",
]

export const DEFAULT_TOOL_EXPOSURE: ToolExposure = "direct"

const registry = new Map<string, ToolExposure>()

/** 登记工具的暴露层。 */
export function setToolExposure(id: string, exposure: ToolExposure): void {
  registry.set(id, exposure)
}

/** 查工具的暴露层；未登记时为 direct。 */
export function getToolExposure(id: string): ToolExposure {
  return registry.get(id) ?? DEFAULT_TOOL_EXPOSURE
}

/** 导出全部非默认登记（便于诊断与测试）。 */
export function listToolExposures(): Record<string, ToolExposure> {
  return Object.fromEntries(registry.entries())
}

/** 是否直接暴露给模型（direct / model-only）。 */
export function isModelVisible(exposure: ToolExposure): boolean {
  return exposure === "direct" || exposure === "model-only"
}

/** 是否进入 tool_search 语料（hidden 不进）。 */
export function isSearchable(exposure: ToolExposure): boolean {
  return exposure !== "hidden"
}

/** 是否默认可直接调用（deferred 需先被检索命中）。 */
export function isDirectlyCallable(exposure: ToolExposure): boolean {
  return exposure === "direct" || exposure === "model-only"
}
