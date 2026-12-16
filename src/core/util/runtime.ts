export * as Runtime from "./runtime"

/**
 * 运行时探测（单一事实来源）：Node 为默认目标（build.mjs GYC_RUNTIME 默认 node），
 * Bun 仅作为 GYC_RUNTIME=bun 构建目标的回退。所有运行时分支判断统一走本模块，
 * 避免散落各处的 `typeof Bun` 语义漂移。
 */
export const isBunRuntime: boolean = typeof Bun !== "undefined"

/** 诊断展示用运行时标签（Bun x.y.z / Node vxx）。 */
export const runtimeLabel: string = isBunRuntime ? `Bun ${Bun.version}` : `Node ${process.version}`
