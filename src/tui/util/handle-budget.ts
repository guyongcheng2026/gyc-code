/**
 * opentui 原生句柄预算（长会话 / 超长会话崩溃的根治闸门）。
 *
 * 背景：opentui 0.5.6 的原生句柄表上限为 65,535（实测第 65,535 次
 * createTextBuffer 即返回无效句柄，表现为「打开会话即退出」）。句柄按
 * 「同时存活」计：单个 <text> 约占 3 个句柄（text_buffer + text_buffer_view +
 * native_renderable），带边框的 <box> 另占 1 个。
 *
 * 既有虚拟化（virtual-window.ts）只约束**消息条数**，不约束：
 *   - 单条消息内部的行数（一条 5 万行的工具输出即可独占全部预算）
 *   - 消息区之外的常驻 renderable（diff-viewer / sidebar / which-key / 浮层）
 * 本模块提供全局计数与估算，供渲染点查询是否还能挂载富渲染。
 *
 * 设计取舍：opentui 未暴露「已用句柄数」读取接口，故采用**保守估算 + 全局
 * 累计**：估算函数按行数与折行给出下界，HandleBudget 负责进程内累计与释放。
 * 估算偏保守（宁可提前降级为纯文本，也不撞上限崩溃）。
 */

/** opentui 0.5.6 原生句柄表硬上限（实测值）。 */
export const NATIVE_HANDLE_LIMIT = 65_535

/**
 * 为常驻 renderable 预留的额度：prompt 输入框、sidebar、which-key、
 * dialog 浮层等与消息数量无关的节点。
 *
 * 取 15,000 约占上限 23%，为这些常驻节点 + 布局中间态留出 4 倍余量。
 */
export const RESERVED_HANDLES = 15_000 // knip:ignore（与 PERSISTENT_HANDLE_BUDGET 数值相等但语义不同：前者是预留额度，后者是常驻池大小）

/** 内容区可用句柄预算 = 总上限 − 常驻预留。 */
export const CONTENT_HANDLE_BUDGET = NATIVE_HANDLE_LIMIT - RESERVED_HANDLES

/**
 * 常驻 renderable 池的额度（= RESERVED_HANDLES）。
 *
 * 常驻节点与消息内容共用同一张原生句柄表，此前这部分额度只是从内容预算里
 * 「减掉」，常驻节点的真实占用不进任何计数器：闸门只管内容区，常驻节点把
 * 句柄表撑爆时没有任何信号。现在常驻节点单独占一个池，与内容池分账。
 */
export const PERSISTENT_HANDLE_BUDGET = RESERVED_HANDLES // knip:ignore（与 RESERVED_HANDLES 数值相等但语义不同：前者是常驻池大小，后者是预留额度）

/** 单个 <text> 每渲染行占用的句柄数（text_buffer + view + native_renderable）。 */
export const HANDLES_PER_TEXT_ROW = 3

/** 块级结构（markdown 块 / <box>）额外占用的句柄数。 */
export const HANDLES_PER_BLOCK = 1

/** 估算折行用的默认列宽（真实列宽未知时的保守下界）。 */
const DEFAULT_COLS = 80

/**
 * 估算文本渲染后的视觉行数（含折行）。
 *
 * cols ≤ 1 归一为 1：终端宽度为 0/1 时除零会产生 Infinity 或死循环。
 */
export function visualRows(text: string, cols: number = DEFAULT_COLS): number {
  const width = Math.max(1, Math.floor(cols))
  let rows = 0
  let start = 0
  while (start <= text.length) {
    const end = text.indexOf("\n", start)
    const lineEnd = end === -1 ? text.length : end
    // 长度为 0 的行也占 1 行（空 <text> 同样创建句柄）
    rows += Math.max(1, Math.ceil((lineEnd - start) / width))
    if (end === -1) break
    start = end + 1
  }
  return Math.max(1, rows)
}

/**
 * 估算一段内容挂载为富渲染（markdown / diff / code）时占用的句柄数。
 *
 * 结构：每行按 HANDLES_PER_TEXT_ROW 计，空行分隔出的块各加 HANDLES_PER_BLOCK
 * （markdown 块级渲染会为块创建独立的 style/renderable）。
 */
export function estimateContentHandles(text: string, cols: number = DEFAULT_COLS): number {
  const rows = visualRows(text, cols)
  // 连续空行分隔出的块数（上限取行数，避免异常输入下额外遍历）
  let blocks = 0
  let blank = false
  let start = 0
  while (start <= text.length) {
    const end = text.indexOf("\n", start)
    const lineEnd = end === -1 ? text.length : end
    const isBlank = text.slice(start, lineEnd).trim().length === 0
    if (isBlank) blank = true
    else {
      if (blank) blocks += 1
      blank = false
    }
    if (end === -1) break
    start = end + 1
  }
  return rows * HANDLES_PER_TEXT_ROW + blocks * HANDLES_PER_BLOCK
}

/**
 * 带缓存的句柄估算器。
 *
 * 背景（2026-10-05 排查）：流式输出时 LimitedContent 的 memo 在每个 delta 都重跑
 * estimateContentHandles，而它是两遍全文扫描（visualRows 一遍 + 找块一遍）。
 * 长回复流式期这会变成 O(n) × delta 频率的纯浪费。
 *
 * 复用条件：文本长度变化不足一档、列宽未变。阈值取 512 字符——小于它的增长不会
 * 改变折行估算的量级。文本缩短一律重算（长度差是绝对值判断）。
 */
const RECOMPUTE_THRESHOLD = 512

export interface HandleEstimateCacheOptions {
  /** 注入估算函数，便于测试观测调用次数 */
  estimate?: (text: string, cols: number) => number
  /** 长度变化阈值，默认 512 */
  threshold?: number
}

export function createHandleEstimateCache(options: HandleEstimateCacheOptions = {}) {
  const estimate = options.estimate ?? ((text: string, cols: number) => estimateContentHandles(text, cols))
  const threshold = options.threshold ?? RECOMPUTE_THRESHOLD
  let lastLen = -1
  let lastCols: number | undefined
  let lastValue = 0

  // cols 允许 undefined（与 estimateContentHandles 的默认参数语义一致），
  // 用 NaN 作为「尚未缓存」的哨兵，避免 undefined 与未初始化混淆。
  return (text: string, cols?: number): number => {
    const reusable =
      lastLen >= 0 &&
      Number.isFinite(cols) &&
      cols === lastCols &&
      Math.abs(text.length - lastLen) < threshold
    if (reusable) return lastValue
    lastLen = text.length
    lastCols = cols
    lastValue = estimate(text, cols ?? DEFAULT_COLS)
    return lastValue
  }
}

/** 进程内句柄占用计数器：reserve / release 成对使用，fits 仅查询。 */
export class HandleBudget {
  #limit: number
  #used = 0
  /** 常驻额度：与内容额度分账，互不挤占。 */
  #persistentLimit: number
  #persistentUsed = 0

  constructor(limit: number = CONTENT_HANDLE_BUDGET, persistentLimit: number = PERSISTENT_HANDLE_BUDGET) {
    this.#limit = Math.max(0, Math.floor(limit))
    this.#persistentLimit = Math.max(0, Math.floor(persistentLimit))
  }

  /**
   * 占用 n 个句柄；额度不足返回 false 且不改变占用。
   *
   * 必须拒掉非有限值：入参来自 estimateContentHandles（纯算术，输入含调用方给的列宽）。
   * 一旦算出 NaN，`#used + NaN > limit` 恒为 false，于是 NaN 被累加进 #used，
   * 此后所有比较都是 false —— 闸门被永久焊死，且没有任何报错。
   * 这不是理论风险：reserve 此前只有测试调用，是 LimitedContent 真正挂上富渲染后
   * 才第一次进入生产路径的。
   */
  reserve(n: number): boolean {
    if (!Number.isFinite(n)) return false
    const amount = Math.max(0, Math.floor(n))
    if (this.#used + amount > this.#limit) return false
    this.#used += amount
    return true
  }

  /** 归还 n 个句柄；下限钳到 0，避免 release 顺序颠倒导致负数。非有限值按 0 处理。 */
  release(n: number): void {
    if (!Number.isFinite(n)) return
    const amount = Math.max(0, Math.floor(n))
    this.#used = Math.max(0, this.#used - amount)
  }

  /** 仅查询是否会超限，不改变占用。非有限值一律判为装得下（与 reserve 的拒绝策略一致）。 */
  fits(n: number): boolean {
    if (!Number.isFinite(n)) return false
    return this.#used + Math.max(0, Math.floor(n)) <= this.#limit
  }

  /** 仅查询预留额度是否够用（fits 的别名语义：不占用）。 */
  tryReserve(n: number): boolean {
    return this.reserve(n)
  }

  used(): number {
    return this.#used
  }

  available(): number {
    return Math.max(0, this.#limit - this.#used)
  }

  limit(): number {
    return this.#limit
  }

  exhausted(): boolean {
    return this.#used >= this.#limit || this.#persistentUsed >= this.#persistentLimit
  }

  reset(): void {
    this.#used = 0
    this.#persistentUsed = 0
  }

  /**
   * 占用常驻额度 n 个句柄；额度不足返回 false 且不改变占用。
   *
   * 与 reserve 同样拒掉非有限值：NaN 一旦被累加进占用，此后所有比较恒为
   * false，闸门被永久焊死且没有任何报错。
   */
  reservePersistent(n: number): boolean {
    if (!Number.isFinite(n)) return false
    const amount = Math.max(0, Math.floor(n))
    if (this.#persistentUsed + amount > this.#persistentLimit) return false
    this.#persistentUsed += amount
    return true
  }

  /** 归还常驻额度 n 个句柄；下限钳到 0，避免归还顺序颠倒导致负数。 */
  releasePersistent(n: number): void {
    if (!Number.isFinite(n)) return
    const amount = Math.max(0, Math.floor(n))
    this.#persistentUsed = Math.max(0, this.#persistentUsed - amount)
  }

  persistentUsed(): number {
    return this.#persistentUsed
  }

  persistentAvailable(): number {
    return Math.max(0, this.#persistentLimit - this.#persistentUsed)
  }

  persistentLimit(): number {
    return this.#persistentLimit
  }
}

/** 进程级单例：渲染点共用同一份占用。 */
export const globalHandleBudget = new HandleBudget(CONTENT_HANDLE_BUDGET)

/**
 * 判断一段内容是否还能按富文本挂载；不可用时调用方应降级为纯文本摘要。
 *
 * 纯查询，不产生占用（占用由调用方在节点挂载/卸载时自行 reserve/release）。
 */
export function canRenderRich(text: string, cols: number = DEFAULT_COLS, budget = globalHandleBudget): boolean {
  return budget.fits(estimateContentHandles(text, cols))
}
