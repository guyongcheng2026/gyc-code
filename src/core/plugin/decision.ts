// 扩展可覆写核心决策 + 失败自动回退的标准通路（对齐 pi 的 extensions decide() 契约）。
//
// 语义：扩展只提供「建议」，核心负责最终决策。扩展抛错 → 核心用自己的默认决策，
// 扩展返回 undefined（不想介入）→ 同样走核心默认。扩展因此是「建议层」，
// 优化类能力（缓存预热、压缩策略、渲染节流）由此获得「可被用户扩展，但永不成为单点故障」的属性。
export interface DecisionOutcome<T> {
  /** 最终生效的决策值。 */
  readonly value: T
  /** 决策来源：core=核心默认，extension=扩展建议被采纳。 */
  readonly source: "core" | "extension"
  /** 采纳扩展建议时的理由（扩展可自带）。 */
  readonly reason?: string
  /** 扩展出错时的错误描述（已回退到核心决策）。 */
  readonly error?: string
}

export interface DecideInput<T> {
  /** 核心默认决策。 */
  readonly core: () => T
  /** 扩展建议：返回 undefined 表示不介入。 */
  readonly extension?: (() => T | undefined) | undefined
}

export function decideWithFallback<T>(input: DecideInput<T>): DecisionOutcome<T> {
  if (input.extension === undefined) return { value: input.core(), source: "core" }
  try {
    const suggested = input.extension()
    if (suggested === undefined) return { value: input.core(), source: "core" }
    return { value: suggested, source: "extension" }
  } catch (error) {
    return {
      value: input.core(),
      source: "core",
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export async function decideAsyncWithFallback<T>(input: {
  readonly core: () => T | Promise<T>
  readonly extension?: (() => T | undefined | Promise<T | undefined>) | undefined
}): Promise<DecisionOutcome<T>> {
  if (input.extension === undefined) return { value: await input.core(), source: "core" }
  try {
    const suggested = await input.extension()
    if (suggested === undefined) return { value: await input.core(), source: "core" }
    return { value: suggested, source: "extension" }
  } catch (error) {
    return {
      value: await input.core(),
      source: "core",
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
