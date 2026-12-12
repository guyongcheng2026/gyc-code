// 启动分段计时（对齐 pi agent 的 PI_TIMING）。
// 目的：让「gyccode 启动到底慢在哪」这类问题能立刻给出答案，而不是靠猜。
// 用法：GYCCODE_TIMING=1 gyc ...；分段点用 markTiming(ns, label) 打点，
// 进程收尾用 reportTimings() 输出。关闭时全部空操作——计时本身绝不能成为启动开销。
import { performance } from "node:perf_hooks"

export type TimingNamespace = "main" | "extensions"

const timings = new Map<TimingNamespace, Map<string, number>>()

export function timingEnabled(): boolean {
  const value = process.env.GYCCODE_TIMING
  if (value === undefined) return false
  const normalized = value.trim().toLowerCase()
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "off"
}

export function markTiming(namespace: TimingNamespace, label: string, durationMs = 0): void {
  if (!timingEnabled()) return
  const bucket = timings.get(namespace) ?? new Map<string, number>()
  timings.set(namespace, bucket)
  bucket.set(label, (bucket.get(label) ?? 0) + durationMs)
}

export const measureTiming = async <A>(
  namespace: TimingNamespace,
  label: string,
  fn: () => A | Promise<A>,
): Promise<A> => {
  if (!timingEnabled()) return await fn()
  const start = performance.now()
  try {
    return await fn()
  } finally {
    markTiming(namespace, label, performance.now() - start)
  }
}

export function resetTimings(): void {
  timings.clear()
}

export function reportTimings(): string {
  if (!timingEnabled()) return ""
  const lines: string[] = []
  for (const namespace of [...timings.keys()].sort()) {
    const bucket = timings.get(namespace)!
    lines.push(`[timing:${namespace}]`)
    for (const [label, ms] of [...bucket.entries()].sort((a, b) => b[1] - a[1])) {
      lines.push(`  ${label}: ${ms.toFixed(1)}ms`)
    }
  }
  return lines.join("\n")
}
