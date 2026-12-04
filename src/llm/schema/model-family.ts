/**
 * 模型家族判断谓词，集中各提供商模型 ID 的子串/正则判断，
 * 避免同一判断在多个文件中重复编写（如 id.includes("claude")）。
 */

export function isClaude(modelID: string): boolean {
  return modelID.includes("claude")
}

export function isGemini(modelID: string): boolean {
  return modelID.includes("gemini")
}

export function isGPT5(modelID: string): boolean {
  return /(?:^|\/)gpt-5(?:[.-]|$)/i.test(modelID)
}

export function isQwen(modelID: string): boolean {
  return modelID.includes("qwen")
}

export function isKimi(modelID: string): boolean {
  return modelID.toLowerCase().includes("kimi")
}
