// 压缩边界的 system prompt + 工具状态快照。
//
// 目的：压缩后用同一份快照重建请求前缀，system/tools 字节保持不变 →
// 服务商缓存断点仍命中（对齐 pi 的 CompactionEntry.systemMessage）。
// 本模块是纯函数：构建 / 解析 / 字节一致性判定，便于单测与复用。
export interface CompactionSnapshotTool {
  readonly name: string
  readonly description: string
}

export interface CompactionSnapshot {
  readonly system: unknown
  readonly tools: readonly CompactionSnapshotTool[]
}

/** 构建快照（JSON 文本）。只保留工具的 name/description——工具 schema 变化属于「字节变了」，本就该重算。 */
export function buildCompactionSnapshot(input: {
  readonly system: unknown
  readonly tools: ReadonlyArray<{ name: string; description: string }>
}): string {
  return JSON.stringify({
    system: input.system,
    tools: input.tools.map((tool) => ({ name: tool.name, description: tool.description })),
  })
}

/** 解析快照；损坏或结构不符返回 undefined（调用方回落现状，不报错）。 */
export function parseCompactionSnapshot(raw: string | undefined): CompactionSnapshot | undefined {
  if (raw === undefined || raw.length === 0) return undefined
  try {
    const parsed = JSON.parse(raw) as { system?: unknown; tools?: unknown }
    if (parsed === null || typeof parsed !== "object") return undefined
    if (!Array.isArray(parsed.tools)) return undefined
    const tools: CompactionSnapshotTool[] = []
    for (const tool of parsed.tools) {
      if (tool === null || typeof tool !== "object") return undefined
      const value = tool as { name?: unknown; description?: unknown }
      if (typeof value.name !== "string" || typeof value.description !== "string") return undefined
      tools.push({ name: value.name, description: value.description })
    }
    return { system: parsed.system, tools }
  } catch {
    return undefined
  }
}

/**
 * 当前前缀是否与快照字节一致。
 * 不一致就必须用当前值重建（工具集/系统提示变了 → 缓存本就该重算，
 * 强行套用旧快照反而会让模型看到过期的工具描述）。
 */
export function matchesCompactionSnapshot(
  current: { system: unknown; tools: ReadonlyArray<{ name: string; description: string }> },
  snapshot: CompactionSnapshot | undefined,
): boolean {
  if (snapshot === undefined) return false
  return buildCompactionSnapshot(current) === buildCompactionSnapshot({ system: snapshot.system, tools: snapshot.tools })
}
