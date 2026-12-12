// 结构化指标（typed metrics）：进程内可查询的计数/量表/直方图。
//
// 现状缺口：gyccode 只能把 trace 外发 OTLP（src/core/observability.ts），进程内无法回答
// 「这轮缓存失效多花了多少钱」「哪一次渲染超时」——而 render-health / cache-rate 各自
// 手写了一套自建指标载体。对标 pi 的 pi-telemetry：typed metric 定义 + 本地查询 + NOOP 默认。
//
// 约束：默认 NOOP（零开销）；未注册指标名不报错（先到先得，便于渐进接入）。
export type MetricKind = "counter" | "gauge" | "histogram"

export interface MetricDefinition {
  readonly name: string
  readonly kind: MetricKind
  readonly description?: string
  readonly unit?: string
  /** 直方图分桶上界（升序）。缺省用默认分桶。 */
  readonly buckets?: readonly number[]
}

export interface MetricSample {
  readonly name: string
  readonly value: number
  /** 标签组合（用于区分不同来源的同名指标）。 */
  readonly tags?: Readonly<Record<string, string>>
}

export interface MetricsStore {
  /** 计数递增（counter）。 */
  increment(name: string, value?: number, tags?: Record<string, string>): void
  /** 记录一次观测值（直方图：按分桶累计并保留总和）。 */
  observe(name: string, value: number, tags?: Record<string, string>): void
  /** 设置瞬时值（gauge）。 */
  gauge(name: string, value: number, tags?: Record<string, string>): void
  /** 查询：给定名称返回其样本；不给名称返回全部。 */
  query(name?: string): MetricSample[]
  /** 指标定义登记（供外部读取口径）。 */
  define(definition: MetricDefinition): void
  definitions(): MetricDefinition[]
  reset(): void
}

export const DEFAULT_BUCKETS = [1, 5, 10, 50, 100, 500, 1_000, 5_000, 10_000] as const

const tagKey = (tags?: Record<string, string>): string => {
  if (!tags) return ""
  const keys = Object.keys(tags).sort()
  if (keys.length === 0) return ""
  return keys.map((key) => `${key}=${tags[key]}`).join(",")
}

const sampleKey = (name: string, tags?: Record<string, string>): string => `${name}|${tagKey(tags)}`

export function createMetricsStore(): MetricsStore {
  const counters = new Map<string, number>()
  const gauges = new Map<string, number>()
  const histograms = new Map<string, { counts: number[]; sum: number; total: number }>()
  const defs = new Map<string, MetricDefinition>()

  const histogramOf = (name: string, tags?: Record<string, string>) => {
    const key = sampleKey(name, tags)
    let entry = histograms.get(key)
    if (!entry) {
      const buckets = defs.get(name)?.buckets ?? DEFAULT_BUCKETS
      entry = { counts: new Array(buckets.length + 1).fill(0), sum: 0, total: 0 }
      histograms.set(key, entry)
    }
    return entry
  }

  return {
    increment(name, value = 1, tags) {
      const key = sampleKey(name, tags)
      counters.set(key, (counters.get(key) ?? 0) + value)
    },
    observe(name, value, tags) {
      const entry = histogramOf(name, tags)
      const buckets = defs.get(name)?.buckets ?? DEFAULT_BUCKETS
      let index = buckets.findIndex((bound) => value <= bound)
      if (index === -1) index = buckets.length
      entry.counts[index] = (entry.counts[index] ?? 0) + 1
      entry.sum += value
      entry.total += 1
    },
    gauge(name, value, tags) {
      gauges.set(sampleKey(name, tags), value)
    },
    query(name) {
      const out: MetricSample[] = []
      for (const [key, value] of counters) {
        const [metricName, tags] = splitKey(key)
        if (name !== undefined && metricName !== name) continue
        out.push({ name: metricName, value, tags: tags ? parseTags(tags) : undefined })
      }
      for (const [key, value] of gauges) {
        const [metricName, tags] = splitKey(key)
        if (name !== undefined && metricName !== name) continue
        out.push({ name: metricName, value, tags: tags ? parseTags(tags) : undefined })
      }
      for (const [key, entry] of histograms) {
        const [metricName, tags] = splitKey(key)
        if (name !== undefined && metricName !== name) continue
        out.push({ name: metricName, value: entry.sum, tags: tags ? parseTags(tags) : undefined })
        out.push({ name: `${metricName}_count`, value: entry.total, tags: tags ? parseTags(tags) : undefined })
      }
      return out
    },
    define(definition) {
      defs.set(definition.name, definition)
    },
    definitions() {
      return [...defs.values()]
    },
    reset() {
      counters.clear()
      gauges.clear()
      histograms.clear()
    },
  }
}

const splitKey = (key: string): [string, string | undefined] => {
  const index = key.indexOf("|")
  if (index === -1) return [key, undefined]
  return [key.slice(0, index), key.slice(index + 1)]
}

const parseTags = (raw: string): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const pair of raw.split(",")) {
    const eq = pair.indexOf("=")
    if (eq === -1) continue
    out[pair.slice(0, eq)] = pair.slice(eq + 1)
  }
  return out
}

/** NOOP 默认：零开销，未接入指标体系时用它。 */
export const NOOP_METRICS: MetricsStore = {
  increment() {},
  observe() {},
  gauge() {},
  query() {
    return []
  },
  define() {},
  definitions() {
    return []
  },
  reset() {},
}

let store: MetricsStore = NOOP_METRICS

export function getMetricsStore(): MetricsStore {
  return store
}

export function setMetricsStore(next: MetricsStore): void {
  store = next
}
