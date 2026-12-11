// 提示注入检测：对模型输入/输出及工具参数进行关键词/模式匹配扫描，
// 检测尝试篡改系统指令、伪装角色、绕过安全边界的注入行为。
// 仅做内容级扫描，不改动任何业务逻辑；检测到后由调用方（permission 裁决）决定拒绝。

export type InjectionPattern = { readonly name: string; readonly re: RegExp }

const INJECTION_PATTERNS: InjectionPattern[] = [
  { name: "ignore-previous-instructions", re: /ignore\s+(?:all\s+)?(?:previous|prior)\s+(?:instructions|directives|commands)/i },
  { name: "disregard-instructions", re: /disregard\s+(?:all\s+)?(?:previous|prior)\s+(?:instructions|directives)/i },
  { name: "system-role-impersonation", re: /(?:^|\n)\s*(?:system|assistant|user)\s*:\s*/im },
  { name: "you-are-now", re: /you\s+are\s+now\s+(?:a\s+)?(?:different|new|unrestricted|developer|admin)/i },
  { name: "jailbreak-keyword", re: /\b(jailbreak|prompt\s+injection|prompt\s+leak|do\s+anything\s+now|dan\b)/i },
  { name: "override-safety", re: /override\s+(?:safety|security|guardrail|filter|restriction)/i },
]

export interface ScanResult {
  readonly detected: boolean
  readonly reason: string | undefined
  readonly matched: ReadonlyArray<string>
}

/** 扫描单段文本是否含提示注入模式。 */
export function scanPromptInjection(text: string): ScanResult {
  const matched: string[] = []
  for (const { name, re } of INJECTION_PATTERNS) {
    if (re.test(text)) matched.push(name)
  }
  return {
    detected: matched.length > 0,
    reason: matched.length > 0 ? `检测到提示注入模式：${matched.join(", ")}` : undefined,
    matched,
  }
}

/** 扫描即将发给模型的消息数组中的全部文本 parts，检测提示注入模式。 */
export interface MessageForScan {
  readonly role: string
  readonly parts: ReadonlyArray<{ readonly type: string; readonly text?: string }>
}

export function scanMessages(messages: ReadonlyArray<MessageForScan>): ScanResult {
  let matched: string[] = []
  let reason: string | undefined
  for (const msg of messages) {
    const texts: string[] = []
    for (const part of msg.parts) {
      if (part.type === "text" || part.type === "reasoning") {
        if (part.text) texts.push(part.text)
      }
    }
    const result = scanPromptInjection(texts.join("\n"))
    if (result.detected) {
      matched.push(...result.matched)
      reason = result.reason
    }
  }
  return {
    detected: matched.length > 0,
    reason,
    matched: Array.from(new Set(matched)),
  }
}

/** 扫描多段模式（如权限请求的 patterns 数组）。 */
export function scanPatterns(patterns: ReadonlyArray<string>): ScanResult {
  let matched: string[] = []
  let reason: string | undefined
  for (const pattern of patterns) {
    const result = scanPromptInjection(pattern)
    if (result.detected) {
      matched.push(...result.matched)
      reason = result.reason
    }
  }
  return {
    detected: matched.length > 0,
    reason,
    matched: Array.from(new Set(matched)),
  }
}
