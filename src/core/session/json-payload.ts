// 统一解析 SQLite `json_group_array(...)` 的单行 payload。
// decision-trace / history 等模块都用「聚合为单行 JSON → 取 payload → 解析」模式，
// 统一到此处避免重复的 try/catch 与空值处理。
export function parseJsonPayload<T>(payload: string | undefined | null): T[] {
  if (!payload) return []
  try {
    const parsed: unknown = JSON.parse(payload)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}
