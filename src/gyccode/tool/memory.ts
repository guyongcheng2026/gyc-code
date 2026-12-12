// 记忆工具：让 agent 主动检索/读取跨会话记忆，而不只依赖系统提示的被动注入。
// 与 hermes 的 memory_search / memory_read 对齐；只读，写入仍走 `gyc memory write`。
import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { readMemories, searchMemories, type MemoryEntry } from "../memory/memory-bridge"

const SEARCH_DESCRIPTION = `Search the user's persistent cross-session memory.

Use when you need to recall past decisions, project facts, or user preferences that are not present in the current context.
Returns the most relevant entries with their keys. Read-only.`

const READ_DESCRIPTION = `Read the user's persistent cross-session memory.

Omit "key" to list all stored memories; pass a key to read one entry. Read-only.
Prefer memory_search for keyword lookups; use this when you need the full memory content.`

export const SearchParameters = Schema.Struct({
  query: Schema.String.annotate({ description: "Keyword or phrase to search for in memory" }),
  limit: Schema.optional(Schema.Number).annotate({ description: "Max entries to return (default 5, max 20)" }),
})

export const ReadParameters = Schema.Struct({
  key: Schema.optional(Schema.String).annotate({ description: "Memory key to read; omit to list all" }),
})

type MemoryMetadata = { count: number }

export function formatMemoryEntries(entries: readonly MemoryEntry[]): string {
  return entries.map((entry, index) => `${index + 1}. [${entry.key}] ${entry.value}`).join("\n")
}

export function buildMemorySearchOutput(query: string, entries: readonly MemoryEntry[]): string {
  if (entries.length === 0) return `No memory matched "${query}".`
  const noun = entries.length === 1 ? "entry" : "entries"
  return `Found ${entries.length} memory ${noun} for "${query}":\n${formatMemoryEntries(entries)}`
}

export function buildMemoryReadOutput(entries: readonly MemoryEntry[], key?: string): string {
  if (key !== undefined && key !== "") {
    const hit = entries.find((entry) => entry.key === key)
    if (!hit) return `No memory entry with key "${key}".`
    return `[${hit.key}]\n${hit.value}`
  }
  if (entries.length === 0) return "Memory is empty."
  const noun = entries.length === 1 ? "entry" : "entries"
  return `${entries.length} memory ${noun}:\n${formatMemoryEntries(entries)}`
}

export const MemorySearchTool = Tool.define<typeof SearchParameters, MemoryMetadata, never>(
  "memory_search",
  Effect.gen(function* () {
    return {
      description: SEARCH_DESCRIPTION,
      parameters: SearchParameters,
      execute: (params, _ctx) =>
        Effect.gen(function* () {
          const limit = Math.min(Math.max(Math.floor(params.limit ?? 5), 1), 20)
          const hits = yield* Effect.tryPromise({
            try: () => searchMemories(params.query, limit),
            catch: () => new Error("memory search failed"),
          }).pipe(Effect.catch(() => Effect.succeed([] as MemoryEntry[])))
          return {
            title: `${hits.length} memories`,
            output: buildMemorySearchOutput(params.query, hits),
            metadata: { count: hits.length },
          }
        }),
    } satisfies Tool.DefWithoutID<typeof SearchParameters, MemoryMetadata>
  }),
)

export const MemoryReadTool = Tool.define<typeof ReadParameters, MemoryMetadata, never>(
  "memory_read",
  Effect.gen(function* () {
    return {
      description: READ_DESCRIPTION,
      parameters: ReadParameters,
      execute: (params, _ctx) =>
        Effect.gen(function* () {
          const entries = yield* Effect.tryPromise({
            try: () => readMemories(),
            catch: () => new Error("memory read failed"),
          }).pipe(Effect.catch(() => Effect.succeed([] as MemoryEntry[])))
          return {
            title: params.key ? `memory ${params.key}` : `${entries.length} memories`,
            output: buildMemoryReadOutput(entries, params.key),
            metadata: { count: entries.length },
          }
        }),
    } satisfies Tool.DefWithoutID<typeof ReadParameters, MemoryMetadata>
  }),
)
