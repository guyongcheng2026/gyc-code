// 缓存预热（对齐 pi agent 的 cache-warmer / cache-warming）。
//
// 背景：prompt 缓存条目有 TTL（Anthropic 5min/1h），空闲或长间隔后必然过期，
// 下一轮要按全量价重写整段前缀。pi 的做法是：在 TTL 到期前用一次
// **maxTokens=1 的重放请求**给缓存条目续命，把「被动全价」变成「主动可控」。
//
// 三条硬约束（照搬 pi 的设计）：
//   1) 经济性优先：只有「续跑概率 × 缺失成本 − 预热成本」≥ 0.05 美元才预热；
//   2) 重放必须与原请求同 cache key，否则等于把缓存写坏（Anthropic budget thinking 不可重放）；
//   3) 预热是优化不是保障：任何失败一律静默，绝不影响主链路。

/** streaming 相位：预热最长持续时间（1 小时） */
export const CACHE_WARMING_MAX_AGE_MS = 60 * 60_000
/** idle 相位：更短视野（30 分钟）——续跑概率随空闲时长下降，估计不再可靠 */
export const CACHE_WARMING_MAX_IDLE_AGE_MS = 30 * 60_000
/** 预热至少要省这么多美元才值得 */
export const CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS = 0.05
/** 空闲期「下一轮真会来」的概率（实测常量；逐会话估计并不更准） */
export const CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY = 0.15

export type CacheWarmingPhase = "streaming" | "idle"
export type CacheWarmingAction = "warm" | "stop"

/** 每百万 token 的美元价格 */
export interface CacheWarmingPrice {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

export interface CacheWarmingDecision {
  readonly phase: CacheWarmingPhase
  /** 预热这一次要花多少钱（一次 cache read + 1 个输出 token） */
  readonly warmCost: number
  /** 缓存条目若丢失，下一轮要多花多少钱 */
  readonly missCost: number
  /** 下一轮真会到来（且在过期前）的概率 */
  readonly continuationProbability: number
  /** 期望节省 = continuationProbability × missCost − warmCost */
  readonly expectedSavings: number
  /** 价格或 token 数未知时为 false（此时不做决策） */
  readonly economicsAvailable: boolean
  readonly action: CacheWarmingAction
}

const priceOf = (
  price: CacheWarmingPrice,
  tokens: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number },
): number => {
  const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...tokens }
  return (
    (t.input * price.input +
      t.output * price.output +
      t.cacheRead * price.cacheRead +
      t.cacheWrite * price.cacheWrite) /
    1_000_000
  )
}

/**
 * TTL 的 90% 处刷新，且至少留 10s 余量（给网络与服务端留缓冲）。
 * TTL ≤ 10s 不值得预热——刷新窗口比请求本身还短。
 */
export function getCacheWarmingDelayMs(ttlMs: number | undefined): number | undefined {
  if (ttlMs === undefined || !Number.isFinite(ttlMs) || ttlMs <= 10_000) return undefined
  return Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - 10_000)))
}

/** 模型声明的缓存寿命（秒）→ 毫秒；未声明或关闭时为 undefined。 */
export function getPromptCacheTtlMs(input: {
  readonly retention?: "none" | "short" | "long"
  readonly shortSeconds?: number
  readonly longSeconds?: number
} | undefined): number | undefined {
  if (input === undefined) return undefined
  if (input.retention === "none") return undefined
  const seconds = input.retention === "long" ? input.longSeconds : input.shortSeconds
  return seconds === undefined ? undefined : seconds * 1000
}

/**
 * 该请求能否被原样重放（重放必须与原请求同 cache key）。
 * Anthropic 的 budget-based thinking 会由 max_tokens 派生 budget_tokens，
 * 而 Anthropic 按它给缓存条目做 key——改动 max_tokens 就会换一个缓存条目，
 * 等于把原缓存写坏。此时判为不可重放。
 */
export function isCacheWarmingReplayable(input: {
  readonly reasoning?: boolean
  readonly api?: string
  readonly forceAdaptiveThinking?: boolean
} | undefined): boolean {
  if (!input?.reasoning || input.api !== "anthropic-messages") return true
  return input.forceAdaptiveThinking === true
}

/** 预热请求的选项：输出压到 1 token、不重试、不推进会话的 provider 线程状态。 */
export interface CacheWarmingRequestOptions {
  readonly maxTokens: number
  readonly disableContinuation: boolean
  readonly maxRetries: number
}

export function getCacheWarmingRequestOptions(): CacheWarmingRequestOptions {
  return { maxTokens: 1, disableContinuation: true, maxRetries: 0 }
}

/**
 * 经济性投票：这次预热值不值。
 * 命中价与全量价的差额即「缓存条目丢失后多花的钱」（missCost）；
 * 预热自身要花「一次 cache read + 1 个输出 token」（warmCost）。
 */
export function evaluateCacheWarming(input: {
  readonly promptTokens: number
  readonly price: CacheWarmingPrice
  readonly phase: CacheWarmingPhase
}): CacheWarmingDecision {
  const { promptTokens, price, phase } = input
  const cacheHitCost = priceOf(price, { cacheRead: promptTokens })
  const cacheMissCost = priceOf(
    price,
    price.cacheWrite > 0 ? { cacheWrite: promptTokens } : { input: promptTokens },
  )
  const warmCost = priceOf(price, { cacheRead: promptTokens, output: 1 })
  const missCost = Math.max(0, cacheMissCost - cacheHitCost)
  const continuationProbability =
    phase === "idle" ? CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY : 1
  const economicsAvailable = promptTokens > 0 && (cacheHitCost > 0 || cacheMissCost > 0)
  const expectedSavings = continuationProbability * missCost - warmCost
  return {
    phase,
    warmCost,
    missCost,
    continuationProbability,
    expectedSavings,
    economicsAvailable,
    action: expectedSavings >= CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS ? "warm" : "stop",
  }
}

/** 相位对应的最长预热时长。 */
export function getCacheWarmingMaxAgeMs(phase: CacheWarmingPhase): number {
  return phase === "idle" ? CACHE_WARMING_MAX_IDLE_AGE_MS : CACHE_WARMING_MAX_AGE_MS
}
