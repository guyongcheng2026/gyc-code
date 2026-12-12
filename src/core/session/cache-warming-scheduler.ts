// 缓存预热调度器：把「决策」（cache-warmer 的数字）与「调度」（何时发起重放）分开。
//
// 与 pi agent 同构的分工：cache-warming 模块负责数字（经济性投票 / TTL 推导 /
// 重放安全性），host 负责调度。本模块提供与宿主无关的调度器——宿主只需提供
// 「重放上一次请求」的能力（replay），其余（是否预热、何时预热、失败怎么办）
// 全部收敛在这里，保证「优化不成为单点故障」。
import {
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  getCacheWarmingRequestOptions,
  type CacheWarmingDecision,
  type CacheWarmingPhase,
  type CacheWarmingPrice,
  type CacheWarmingRequestOptions,
} from "./cache-warmer"

export type CacheWarmingMode = "off" | "streaming" | "idle"

export interface WarmableRequest {
  /** 上一次请求的总输入 token（含缓存命中） */
  readonly promptTokens: number
  /** 上一次请求写入的缓存条目寿命（毫秒）；未知则不预热 */
  readonly ttlMs?: number
  /** 每百万 token 的美元价格 */
  readonly price: CacheWarmingPrice
  /** 是否可安全重放（Anthropic budget thinking 不可重放——改了 max_tokens 就换了 cache key） */
  readonly replayable?: boolean
  /** 重放上一次请求：输出压到 1 token，不重试，不推进 provider 线程状态 */
  readonly replay: (options: CacheWarmingRequestOptions) => Promise<void>
}

export interface WarmingSchedulerOptions {
  /** off=关闭；streaming=流式期预热；idle=空闲期预热（续跑概率更低） */
  readonly mode: CacheWarmingMode
  /** 相位：决定续跑概率与最长预热窗口。缺省按 mode 推导。 */
  readonly phase?: CacheWarmingPhase
  readonly now?: () => number
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

export interface WarmScheduleResult {
  readonly scheduled: boolean
  /** 未调度的原因（可观测，便于判断「为什么不预热」） */
  readonly reason:
    | "scheduled"
    | "disabled"
    | "no-ttl"
    | "ttl-too-short"
    | "not-replayable"
    | "not-worth-it"
    | "no-price"
  readonly decision?: CacheWarmingDecision
  readonly delayMs?: number
}

const defaultSetTimer = (fn: () => void, ms: number): unknown => {
  const handle = setTimeout(fn, ms)
  handle.unref?.()
  return handle
}

export class CacheWarmingScheduler {
  private readonly options: WarmingSchedulerOptions
  private handle: unknown

  constructor(options: WarmingSchedulerOptions) {
    this.options = options
  }

  /** 安排一次预热；返回决策与原因。任何失败都不抛给调用方。 */
  schedule(input: WarmableRequest): WarmScheduleResult {
    const mode = this.options.mode
    if (mode === "off") return { scheduled: false, reason: "disabled" }
    if (!input.price || (input.price.input <= 0 && input.price.cacheRead <= 0)) {
      return { scheduled: false, reason: "no-price" }
    }
    if (input.ttlMs === undefined) return { scheduled: false, reason: "no-ttl" }
    const delayMs = getCacheWarmingDelayMs(input.ttlMs)
    if (delayMs === undefined) return { scheduled: false, reason: "ttl-too-short" }
    if (input.replayable === false) return { scheduled: false, reason: "not-replayable" }

    const phase: CacheWarmingPhase = this.options.phase ?? (mode === "idle" ? "idle" : "streaming")
    const decision = evaluateCacheWarming({
      promptTokens: input.promptTokens,
      price: input.price,
      phase,
    })
    if (!decision.economicsAvailable) return { scheduled: false, reason: "no-price", decision }
    if (decision.action !== "warm") return { scheduled: false, reason: "not-worth-it", decision }

    this.cancel()
    const setTimer = this.options.setTimer ?? defaultSetTimer
    this.handle = setTimer(() => {
      this.handle = undefined
      void input.replay(getCacheWarmingRequestOptions()).catch(() => {
        // 预热是 best-effort：失败静默，绝不影响主链路。
      })
    }, delayMs)

    return { scheduled: true, reason: "scheduled", decision, delayMs }
  }

  /** 取消未到期的预热（会话结束 / 新请求到来时）。 */
  cancel(): void {
    if (this.handle === undefined) return
    const clear = this.options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as never))
    clear(this.handle)
    this.handle = undefined
  }
}
