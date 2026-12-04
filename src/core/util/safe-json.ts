/**
 * 带上下文的安全 JSON 解析，避免在多处重复手写 try/catch。
 * 解析失败时抛出携带 context 的 Error，供上层 Effect.try 捕获并记录日志。
 */
export function safeJsonParse<T = unknown>(text: string, context: string): T {
  try {
    return JSON.parse(text) as T
  } catch (cause) {
    throw new Error(`${context}: JSON 解析失败，${String(cause)}`)
  }
}
