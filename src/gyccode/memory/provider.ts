// 记忆 Provider 抽象：与 hermes MemoryProvider 对齐的可插拔接口。
// 内置实现（builtin）包装 memory-bridge；外部后端只需实现同一接口并 setMemoryProvider 即可替换，
// 宿主（system.ts / prompt.ts）只依赖接口，不感知具体后端。
// 钩子采用「宿主注入抽取能力」的形式：provider 不需要知道 LLM 服务怎么接。
import { Effect } from "effect"
import {
  formatMemoriesForPrompt,
  getMemoryAgeMs,
  isTrivialPrompt,
  MEMORY_INJECTION_BUDGET,
  searchMemories,
} from "./memory-bridge"

/** 宿主注入的抽取能力：把一段对话提炼为记忆条目并落盘，返回新增条数。 */
export type ExtractFn = (conversation: string) => Effect.Effect<number>

export interface PreCompressContext {
  /** 即将被压缩的消息 */
  readonly messages: readonly unknown[]
  readonly extract: ExtractFn
}

export interface DelegationContext {
  readonly task: string
  readonly result: string
  readonly childSessionID?: string
  readonly extract: ExtractFn
}

export interface MemoryProvider {
  readonly name: string
  /** 已配置且可用？门控激活（只查配置/依赖，不发网络请求）。 */
  isAvailable(): boolean
  /** 会话启动时的静态系统提示块；动态召回走 prefetch。 */
  systemPromptBlock(): string
  /** 按 query 召回并格式化为可注入文本；无内容返回 undefined。 */
  prefetch(query: string, sessionID: string): Effect.Effect<string | undefined>
  /** 压缩前抽取洞察（在消息被丢弃前保存事实）。 */
  onPreCompress(ctx: PreCompressContext): Effect.Effect<void>
  /** 父侧观察子代理完成（子代理没有自己的 provider 会话）。 */
  onDelegation(ctx: DelegationContext): Effect.Effect<void>
}

/** 从消息数组中提取可见文本（跳过 synthetic），截取尾部 4000 字符。 */
export function conversationFromMessages(messages: readonly unknown[]): string {
  const out: string[] = []
  for (const message of messages) {
    if (message === null || typeof message !== "object") continue
    const parts = (message as { parts?: unknown }).parts
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      if (part === null || typeof part !== "object") continue
      const value = part as { type?: unknown; text?: unknown; synthetic?: unknown }
      if (value.type === "text" && typeof value.text === "string" && value.synthetic !== true) {
        out.push(value.text)
      }
    }
  }
  return out.join("\n").slice(-4000)
}

/** 子代理结果低于该长度视为无沉淀价值（避免把一句话回执写进记忆）。 */
const DELEGATION_MIN_RESULT_CHARS = 200

export const builtinMemoryProvider: MemoryProvider = {
  name: "builtin",
  isAvailable: () => true,
  systemPromptBlock: () => "",
  prefetch: (query: string) =>
    Effect.gen(function* () {
      if (isTrivialPrompt(query)) return undefined
      const entries = yield* Effect.promise(() => searchMemories(query))
      const ageMs = yield* Effect.promise(() => getMemoryAgeMs())
      return formatMemoriesForPrompt(entries, MEMORY_INJECTION_BUDGET, ageMs)
    }),
  onPreCompress: (ctx: PreCompressContext) =>
    Effect.gen(function* () {
      const conversation = conversationFromMessages(ctx.messages)
      if (!conversation.trim()) return
      yield* ctx.extract(conversation).pipe(Effect.catchCause(() => Effect.void))
    }),
  onDelegation: (ctx: DelegationContext) =>
    Effect.gen(function* () {
      const result = ctx.result.trim()
      if (result.length < DELEGATION_MIN_RESULT_CHARS) return
      yield* ctx
        .extract(`任务：${ctx.task}\n\n结果：${result.slice(0, 4000)}`)
        .pipe(Effect.catchCause(() => Effect.void))
    }),
}

let activeProvider: MemoryProvider = builtinMemoryProvider

export function getMemoryProvider(): MemoryProvider {
  return activeProvider
}

/** 替换当前 provider（外部后端 / 测试用）。 */
export function setMemoryProvider(provider: MemoryProvider): void {
  activeProvider = provider
}
