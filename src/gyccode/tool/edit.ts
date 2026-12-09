// the approaches in this edit tool are sourced from
// https://github.com/cline/cline/blob/main/evals/diff-edits/diff-apply/diff-06-23-25.ts
// https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/editCorrector.ts
// https://github.com/cline/cline/blob/main/evals/diff-edits/diff-apply/diff-06-26-25.ts

import * as path from "path"
import { Effect, Option, Schema, Semaphore } from "effect"
import * as Tool from "./tool"
import { LSP } from "@/lsp/lsp"
import { createTwoFilesPatch, diffLines } from "diff"
import DESCRIPTION from "./edit.txt"
import { FileSystem } from "@gyccode/core/filesystem"
import { FileMutation } from "@gyccode/core/file-mutation"
import { Watcher } from "@gyccode/core/filesystem/watcher"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Format } from "../format"
import { InstanceState } from "@/effect/instance-state"
import { Snapshot } from "@/snapshot"
import { assertExternalDirectoryEffect } from "./external-directory"
import { FSUtil } from "@gyccode/core/fs-util"
import * as Bom from "@/util/bom"
import { ReadCache } from "./read-cache"
import { backup, backupRoot } from "./file-backup"

function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n")
}

function detectLineEnding(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n"
}

function convertToLineEnding(text: string, ending: "\n" | "\r\n"): string {
  if (ending === "\n") return text
  return text.replaceAll("\n", "\r\n")
}

// 锁条目带引用计数（users = 持有者 + 等待者），回收口径与
// src/core/effect/keyed-mutex.ts 的 `users--` 归零回收一致。
//
// P1-1 修复：原实现按插入序（LRU）无条件驱逐最老条目，注释断言「被驱逐的锁
// 从未在使用中」。该断言不成立 —— 持有者确实握着旧
// 信号量引用，但被驱逐后新调用方会为同一路径**新建第二个信号量**，两者互不阻塞，
// 同一文件的读-改-写即可交错，造成丢更新。触发条件：单会话累计编辑过 200+ 个不同
// 文件后再编辑早期文件。
type LockEntry = { readonly semaphore: Semaphore.Semaphore; users: number }

const locks = new Map<string, LockEntry>()

const MAX_LOCKS = 200

/** 只回收 users === 0 的条目：在用的锁一旦被删，同一路径就会出现两把互不阻塞的锁。 */
function evictIdleLocks(): void {
  if (locks.size <= MAX_LOCKS) return
  for (const [key, entry] of locks) {
    if (entry.users > 0) continue
    locks.delete(key)
    if (locks.size <= MAX_LOCKS) return
  }
}

const readCache = ReadCache()

/**
 * 按文件路径加锁，串行化同一路径上的读-改-写。
 *
 * 取条目与 `users++` 都在 Effect.suspend 的同步段内完成，中间没有 await 缝隙，
 * 因此不会出现「取到条目 → 被并发回收 → 递增到已死条目」的竞态；归还放在
 * Effect.ensuring 里，成功、失败、中断三条路径都能覆盖。
 */
function lock<A, E, R>(filePath: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.suspend(() => {
    const resolvedFilePath = FSUtil.resolve(filePath)
    const existing = locks.get(resolvedFilePath)
    const entry: LockEntry = existing ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 }
    if (!existing) locks.set(resolvedFilePath, entry)
    entry.users++
    return entry.semaphore.withPermits(1)(effect).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          entry.users--
          evictIdleLocks()
        }),
      ),
    )
  })
}

export const Parameters = Schema.Struct({
  filePath: Schema.String.annotate({ description: "The absolute path to the file to modify" }),
  oldString: Schema.String.annotate({ description: "The text to replace" }),
  newString: Schema.String.annotate({
    description: "The text to replace it with (must be different from oldString)",
  }),
  replaceAll: Schema.optional(Schema.Boolean).annotate({
    description: "Replace all occurrences of oldString (default false)",
  }),
})

export const EditTool = Tool.define(
  "edit",
  Effect.gen(function* () {
    const lsp = yield* LSP.Service
    const afs = yield* FSUtil.Service
    const format = yield* Format.Service
    const events = yield* EventV2Bridge.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          if (!params.filePath) {
            throw new Error("filePath is required")
          }

          if (params.oldString === params.newString) {
            throw new Error("No changes to apply: oldString and newString are identical.")
          }

          const instance = yield* InstanceState.context
          const filePath = path.isAbsolute(params.filePath)
            ? params.filePath
            : path.join(instance.directory, params.filePath)
          yield* assertExternalDirectoryEffect(ctx, filePath)

          let diff = ""
          let contentOld = ""
          let contentNew = ""
          yield* lock(filePath,
            Effect.gen(function* () {
              if (params.oldString === "") {
                const existed = yield* afs.existsSafe(filePath)
                if (existed) {
                  throw new Error(
                    "oldString cannot be empty when editing an existing file. Provide the exact text to replace, or use write for an intentional full-file replacement.",
                  )
                }
                const next = Bom.split(params.newString)
                const desiredBom = next.bom
                contentOld = ""
                contentNew = next.text
                diff = trimDiff(createTwoFilesPatch(filePath, filePath, contentOld, contentNew))
                yield* ctx.ask({
                  permission: "edit",
                  patterns: [path.relative(instance.worktree, filePath)],
                  always: ["*"],
                  metadata: {
                    filepath: filePath,
                    diff,
                  },
                })
                // P1-4：写盘前做文件级备份，误改可单文件回滚到本次写入前
                yield* backup(filePath, { root: backupRoot(instance) })
                yield* Bom.writeFileEncoded(afs, filePath, contentNew, { bom: desiredBom, encoding: "utf-8" })
                if (yield* format.file(filePath)) {
                  contentNew = yield* Bom.syncFile(afs, filePath, desiredBom)
                }
                yield* events.publish(FileSystem.Event.Edited, { file: filePath })
                 yield* events.publish(Watcher.Event.Updated, {
                   file: filePath,
                   event: "add",
                 })
                 // Invalidate cache after a file creation
                 readCache.invalidate(filePath)
                 return
              }

              const info = yield* afs.stat(filePath).pipe(Effect.catch(() => Effect.succeed(undefined)))
              if (!info) throw new Error(`File ${filePath} not found`)
              if (info.type === "Directory") throw new Error(`Path is a directory, not a file: ${filePath}`)
              // Refuse to read a very large file fully into memory - edit needs the
              // whole content to diff, unlike the truncated read tool. For generated
              // artifacts use the write tool for a full-file replacement instead.
              const MAX_EDIT_FILE_SIZE = 5 * 1024 * 1024 // 5MB
              if (Number(info.size) > MAX_EDIT_FILE_SIZE) {
                throw new Error(
                  `File too large to edit: ${filePath} (${Math.round(Number(info.size) / 1024 / 1024)}MB). Use the write tool for a full-file replacement.`,
                )
              }
              if (!readCache.hasRead(filePath)) {
                throw new Error(
                  `File has not been read in this session: ${filePath}. Read it first with the read tool before editing.`,
                )
              }
              const source = yield* Bom.readFile(afs, filePath)
              contentOld = source.text

              const ending = detectLineEnding(contentOld)
              const old = convertToLineEnding(normalizeLineEndings(params.oldString), ending)
              const replacement = convertToLineEnding(normalizeLineEndings(params.newString), ending)

              const next = Bom.split(replace(contentOld, old, replacement, params.replaceAll))
              const desiredBom = source.bom || next.bom
              contentNew = next.text

              diff = trimDiff(
                createTwoFilesPatch(
                  filePath,
                  filePath,
                  normalizeLineEndings(contentOld),
                  normalizeLineEndings(contentNew),
                ),
              )
              yield* ctx.ask({
                              permission: "edit",
                              patterns: [path.relative(instance.worktree, filePath)],
                              always: ["*"],
                              metadata: {
                                filepath: filePath,
                                diff,
                              },
                            })

                            // TOCTOU 防护：审批期间文件可能被外部修改，写入前校验 mtime
                            const preWriteStat = yield* afs.stat(filePath).pipe(Effect.catch(() => Effect.succeed(undefined)))
                            if (
                              preWriteStat &&
                              info &&
                              (Option.getOrNull(preWriteStat.mtime) as Date | null)?.getTime() !== (Option.getOrNull(info.mtime) as Date | null)?.getTime()
                            ) {
                              throw new Error(`File ${filePath} was modified externally during approval. Please re-read and try again.`)
                            }

                            // P1-4：写盘前做文件级备份，误改可单文件回滚到本次写入前
                            yield* backup(filePath, { root: backupRoot(instance) })
                            yield* Bom.writeFileEncoded(afs, filePath, contentNew, { bom: desiredBom, encoding: source.encoding })
              if (yield* format.file(filePath)) {
                contentNew = yield* Bom.syncFile(afs, filePath, desiredBom)
              }
              yield* events.publish(FileSystem.Event.Edited, { file: filePath })
               yield* events.publish(Watcher.Event.Updated, {
                 file: filePath,
                 event: "change",
               })
               // Invalidate cache after editing the file
               readCache.invalidate(filePath)
              diff = trimDiff(
                createTwoFilesPatch(
                  filePath,
                  filePath,
                  normalizeLineEndings(contentOld),
                  normalizeLineEndings(contentNew),
                ),
              )
            }).pipe(Effect.orDie),
          )

          let additions = 0
          let deletions = 0
          for (const change of diffLines(contentOld, contentNew)) {
            if (change.added) additions += change.count || 0
            if (change.removed) deletions += change.count || 0
          }
          const filediff: Snapshot.FileDiff = {
            file: filePath,
            patch: diff,
            additions,
            deletions,
          }

          yield* ctx.metadata({
            metadata: {
              diff,
              filediff,
              diagnostics: {},
            },
          })

          let output = "Edit applied successfully."
          yield* lsp.touchFile(filePath, "document")
          const diagnostics = yield* lsp.diagnostics()
          const normalizedFilePath = FSUtil.normalizePath(filePath)
          const block = LSP.Diagnostic.report(filePath, diagnostics[normalizedFilePath] ?? [])
          if (block) output += `\n\nLSP errors detected in this file, please fix:\n${block}`

          // 写后自动类型检查：把结构化诊断回灌给模型。
          // 内部自带硬超时与异常兜底，绝不允许把主流程挂死。
          const typecheckNotice = yield* Effect.promise(async () => {
            const report = await FileMutation.typecheckDiagnostics(instance.worktree)
            return FileMutation.typecheckNotice(report)
          }).pipe(
            Effect.catchCause(() =>
              Effect.succeed(
                `<tool_error kind="typecheck_failed" tool="edit">自动类型检查异常终止，已跳过，本次改动未做类型验证。</tool_error>`,
              ),
            ),
          )
          if (typecheckNotice) output += `\n\n${typecheckNotice}`

          return {
            metadata: {
              diagnostics,
              diff,
              filediff,
            },
            title: `${path.relative(instance.worktree, filePath)}`,
            output,
          }
        }).pipe(Effect.orDie),
    }
  }),
)

export type Replacer = (content: string, find: string) => Generator<string, void, unknown>

// Similarity thresholds for block anchor fallback matching
const SINGLE_CANDIDATE_SIMILARITY_THRESHOLD = 0.65
const MULTIPLE_CANDIDATES_SIMILARITY_THRESHOLD = 0.65

/** 行级编辑距离占比：0 表示完全一致，1 表示毫无关系。 */
function lineDistance(a: string, b: string): number {
  if (a === b) return 0
  return levenshtein(a, b) / Math.max(a.length, b.length)
}

/**
 * 首尾锚点相同只说明「撞上了」，还不足以认定是同一段代码。要求至少有一行
 * 高度相似（编辑距离占比 <= 0.1）作为确证，挡住「同名同签名、样板行雷同」
 * 的相似函数被误改。过短的行不作为确证依据（`x` / `}` 到处都是）。
 */
function hasCloseLine(blockLines: string[], findLines: string[]): boolean {
  for (const raw of blockLines) {
    const line = raw.trim()
    if (line.length < 8) continue
    for (const rawFind of findLines) {
      const find = rawFind.trim()
      if (find.length < 8) continue
      if (lineDistance(line, find) <= 0.1) return true
    }
  }
  return false
}

/**
 * Levenshtein distance algorithm implementation
 */
function levenshtein(a: string, b: string): number {
  // Handle empty strings
  if (a === "" || b === "") {
    return Math.max(a.length, b.length)
  }
  const matrix = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  )

  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      const prev = matrix[i - 1]
      const cur = matrix[i]
      // 矩阵已按长度分配，正常不会缺行；缺失则跳过本轮
      if (prev === undefined || cur === undefined) continue
      const up = prev[j]
      const left = cur[j - 1]
      const diag = prev[j - 1]
      if (up === undefined || left === undefined || diag === undefined) continue
      cur[j] = Math.min(up + 1, left + 1, diag + cost)
    }
  }
  return matrix[a.length]?.[b.length] ?? 0
}

export const SimpleReplacer: Replacer = function* (_content, find) {
  yield find
}

export const LineTrimmedReplacer: Replacer = function* (content, find) {
  const originalLines = content.split("\n")
  const searchLines = find.split("\n")

  if (searchLines[searchLines.length - 1] === "") {
    searchLines.pop()
  }

  for (let i = 0; i <= originalLines.length - searchLines.length; i++) {
    let matches = true

    for (let j = 0; j < searchLines.length; j++) {
      const original = originalLines[i + j]
      const search = searchLines[j]
      // 行缺失则视为不匹配，跳过本轮
      if (original === undefined || search === undefined) {
        matches = false
        break
      }
      const originalTrimmed = original.trim()
      const searchTrimmed = search.trim()

      if (originalTrimmed !== searchTrimmed) {
        matches = false
        break
      }
    }

    if (matches) {
      let matchStartIndex = 0
      for (let k = 0; k < i; k++) {
        const line = originalLines[k]
        if (line === undefined) continue
        matchStartIndex += line.length + 1
      }

      let matchEndIndex = matchStartIndex
      for (let k = 0; k < searchLines.length; k++) {
        const line = originalLines[i + k]
        if (line === undefined) continue
        matchEndIndex += line.length
        if (k < searchLines.length - 1) {
          matchEndIndex += 1 // Add newline character except for the last line
        }
      }

      yield content.substring(matchStartIndex, matchEndIndex)
    }
  }
}

export const BlockAnchorReplacer: Replacer = function* (content, find) {
  const originalLines = content.split("\n")
  const searchLines = find.split("\n")

  if (searchLines.length < 3) {
    return
  }

  if (searchLines[searchLines.length - 1] === "") {
    searchLines.pop()
  }

  const firstRaw = searchLines[0]
  const lastRaw = searchLines[searchLines.length - 1]
  // 锚点行缺失则不匹配
  if (firstRaw === undefined || lastRaw === undefined) {
    return
  }
  const firstLineSearch = firstRaw.trim()
  const lastLineSearch = lastRaw.trim()
  const searchBlockSize = searchLines.length
  const maxLineDelta = Math.max(1, Math.floor(searchBlockSize * 0.25))

  // Collect all candidate positions where both anchors match
  const candidates: Array<{ startLine: number; endLine: number }> = []
  for (let i = 0; i < originalLines.length; i++) {
    const firstLine = originalLines[i]
    if (firstLine === undefined || firstLine.trim() !== firstLineSearch) {
      continue
    }

    // Look for the matching last line after this first line
    for (let j = i + 2; j < originalLines.length; j++) {
      const lastLine = originalLines[j]
      if (lastLine !== undefined && lastLine.trim() === lastLineSearch) {
        const actualBlockSize = j - i + 1
        if (Math.abs(actualBlockSize - searchBlockSize) <= maxLineDelta) {
          candidates.push({ startLine: i, endLine: j })
        }
        break // Only match the first occurrence of the last line
      }
    }
  }

  // Return immediately if no candidates
  if (candidates.length === 0) {
    return
  }

  // Handle single candidate scenario (using relaxed threshold)
  if (candidates.length === 1) {
    const single = candidates[0]
    if (single === undefined) return
    const { startLine, endLine } = single
    const actualBlockSize = endLine - startLine + 1

    let similarity = 0
    const linesToCheck = Math.min(searchBlockSize - 2, actualBlockSize - 2) // Middle lines only

    if (linesToCheck > 0) {
      for (let j = 1; j < searchBlockSize - 1 && j < actualBlockSize - 1; j++) {
        const originalRaw = originalLines[startLine + j]
        const searchRaw = searchLines[j]
        // 行缺失则跳过本轮相似度比较
        if (originalRaw === undefined || searchRaw === undefined) continue
        const originalLine = originalRaw.trim()
        const searchLine = searchRaw.trim()
        const maxLen = Math.max(originalLine.length, searchLine.length)
        if (maxLen === 0) {
          continue
        }
        const distance = levenshtein(originalLine, searchLine)
        similarity += (1 - distance / maxLen) / linesToCheck

        // Exit early when threshold is reached
        if (similarity >= SINGLE_CANDIDATE_SIMILARITY_THRESHOLD) {
          break
        }
      }
    } else {
      // No middle lines to compare, just accept based on anchors
      similarity = 1.0
    }

    if (similarity >= SINGLE_CANDIDATE_SIMILARITY_THRESHOLD) {
      let matchStartIndex = 0
      for (let k = 0; k < startLine; k++) {
        const line = originalLines[k]
        if (line === undefined) continue
        matchStartIndex += line.length + 1
      }
      let matchEndIndex = matchStartIndex
      for (let k = startLine; k <= endLine; k++) {
        const line = originalLines[k]
        if (line === undefined) continue
        matchEndIndex += line.length
        if (k < endLine) {
          matchEndIndex += 1 // Add newline character except for the last line
        }
      }
      yield content.substring(matchStartIndex, matchEndIndex)
    }
    return
  }

  // Calculate similarity for multiple candidates
  let bestMatch: { startLine: number; endLine: number } | null = null
  let maxSimilarity = -1

  for (const candidate of candidates) {
    const { startLine, endLine } = candidate
    const actualBlockSize = endLine - startLine + 1

    let similarity = 0
    const linesToCheck = Math.min(searchBlockSize - 2, actualBlockSize - 2) // Middle lines only

    if (linesToCheck > 0) {
      for (let j = 1; j < searchBlockSize - 1 && j < actualBlockSize - 1; j++) {
        const originalRaw = originalLines[startLine + j]
        const searchRaw = searchLines[j]
        // 行缺失则跳过本轮相似度比较
        if (originalRaw === undefined || searchRaw === undefined) continue
        const originalLine = originalRaw.trim()
        const searchLine = searchRaw.trim()
        const maxLen = Math.max(originalLine.length, searchLine.length)
        if (maxLen === 0) {
          continue
        }
        const distance = levenshtein(originalLine, searchLine)
        similarity += 1 - distance / maxLen
      }
      similarity /= linesToCheck // Average similarity
    } else {
      // No middle lines to compare, just accept based on anchors
      similarity = 1.0
    }

    if (similarity > maxSimilarity) {
      maxSimilarity = similarity
      bestMatch = candidate
    }
  }

  // Threshold judgment
  if (maxSimilarity >= MULTIPLE_CANDIDATES_SIMILARITY_THRESHOLD && bestMatch) {
    const { startLine, endLine } = bestMatch
    let matchStartIndex = 0
    for (let k = 0; k < startLine; k++) {
      const line = originalLines[k]
      if (line === undefined) continue
      matchStartIndex += line.length + 1
    }
    let matchEndIndex = matchStartIndex
    for (let k = startLine; k <= endLine; k++) {
      const line = originalLines[k]
      if (line === undefined) continue
      matchEndIndex += line.length
      if (k < endLine) {
        matchEndIndex += 1
      }
    }
    yield content.substring(matchStartIndex, matchEndIndex)
  }
}

export const WhitespaceNormalizedReplacer: Replacer = function* (content, find) {
  const normalizeWhitespace = (text: string) => text.replace(/\s+/g, " ").trim()
  const normalizedFind = normalizeWhitespace(find)

  // Handle single line matches
  const lines = content.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    // 行缺失则跳过本轮
    if (line === undefined) continue
    if (normalizeWhitespace(line) === normalizedFind) {
      yield line
    } else {
      // Only check for substring matches if the full line doesn't match
      const normalizedLine = normalizeWhitespace(line)
      if (normalizedLine.includes(normalizedFind)) {
        // Find the actual substring in the original line that matches
        const words = find.trim().split(/\s+/)
        if (words.length > 0) {
          const pattern = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+")
          try {
            const regex = new RegExp(pattern)
            const match = line.match(regex)
            if (match) {
              const matched = match[0]
              if (matched !== undefined) {
                yield matched
              }
            }
          } catch {
            // Invalid regex pattern, skip
          }
        }
      }
    }
  }

  // Handle multi-line matches
  const findLines = find.split("\n")
  if (findLines.length > 1) {
    for (let i = 0; i <= lines.length - findLines.length; i++) {
      const block = lines.slice(i, i + findLines.length)
      if (normalizeWhitespace(block.join("\n")) === normalizedFind) {
        yield block.join("\n")
      }
    }
  }
}

export const IndentationFlexibleReplacer: Replacer = function* (content, find) {
  const removeIndentation = (text: string) => {
    const lines = text.split("\n")
    const nonEmptyLines = lines.filter((line) => line.trim().length > 0)
    if (nonEmptyLines.length === 0) return text

    const minIndent = Math.min(
      ...nonEmptyLines.map((line) => {
        const match = line.match(/^(\s*)/)
        return match ? (match[1] ?? "").length : 0
      }),
    )

    return lines.map((line) => (line.trim().length === 0 ? line : line.slice(minIndent))).join("\n")
  }

  const normalizedFind = removeIndentation(find)
  const contentLines = content.split("\n")
  const findLines = find.split("\n")

  for (let i = 0; i <= contentLines.length - findLines.length; i++) {
    const block = contentLines.slice(i, i + findLines.length).join("\n")
    if (removeIndentation(block) === normalizedFind) {
      yield block
    }
  }
}

export const EscapeNormalizedReplacer: Replacer = function* (content, find) {
  const unescapeString = (str: string): string => {
    return str.replace(/\\(n|t|r|'|"|`|\\|\n|\$)/g, (match, capturedChar) => {
      switch (capturedChar) {
        case "n":
          return "\n"
        case "t":
          return "\t"
        case "r":
          return "\r"
        case "'":
          return "'"
        case '"':
          return '"'
        case "`":
          return "`"
        case "\\":
          return "\\"
        case "\n":
          return "\n"
        case "$":
          return "$"
        default:
          return match
      }
    })
  }

  const unescapedFind = unescapeString(find)

  // Try direct match with unescaped find string
  if (content.includes(unescapedFind)) {
    yield unescapedFind
  }

  // Also try finding escaped versions in content that match unescaped find
  const lines = content.split("\n")
  const findLines = unescapedFind.split("\n")

  for (let i = 0; i <= lines.length - findLines.length; i++) {
    const block = lines.slice(i, i + findLines.length).join("\n")
    const unescapedBlock = unescapeString(block)

    if (unescapedBlock === unescapedFind) {
      yield block
    }
  }
}

export const MultiOccurrenceReplacer: Replacer = function* (content, find) {
  // This replacer yields all exact matches, allowing the replace function
  // to handle multiple occurrences based on replaceAll parameter
  let startIndex = 0

  while (true) {
    const index = content.indexOf(find, startIndex)
    if (index === -1) break

    yield find
    startIndex = index + find.length
  }
}

export const TrimmedBoundaryReplacer: Replacer = function* (content, find) {
  const trimmedFind = find.trim()

  if (trimmedFind === find) {
    // Already trimmed, no point in trying
    return
  }

  // Try to find the trimmed version
  if (content.includes(trimmedFind)) {
    yield trimmedFind
  }

  // Also try finding blocks where trimmed content matches
  const lines = content.split("\n")
  const findLines = find.split("\n")

  for (let i = 0; i <= lines.length - findLines.length; i++) {
    const block = lines.slice(i, i + findLines.length).join("\n")

    if (block.trim() === trimmedFind) {
      yield block
    }
  }
}

export const ContextAwareReplacer: Replacer = function* (content, find) {
  const findLines = find.split("\n")
  if (findLines.length < 3) {
    // Need at least 3 lines to have meaningful context
    return
  }

  // Remove trailing empty line if present
  if (findLines[findLines.length - 1] === "") {
    findLines.pop()
  }

  const contentLines = content.split("\n")

  // Extract first and last lines as context anchors
  const firstRaw = findLines[0]
  const lastRaw = findLines[findLines.length - 1]
  // 锚点行缺失则不匹配
  if (firstRaw === undefined || lastRaw === undefined) return
  const firstLine = firstRaw.trim()
  const lastLine = lastRaw.trim()

  // Find blocks that start and end with the context anchors
  for (let i = 0; i < contentLines.length; i++) {
    const contentFirst = contentLines[i]
    if (contentFirst === undefined || contentFirst.trim() !== firstLine) continue

    // Look for the matching last line
    for (let j = i + 2; j < contentLines.length; j++) {
      const contentLast = contentLines[j]
      if (contentLast !== undefined && contentLast.trim() === lastLine) {
        // Found a potential context block
        const blockLines = contentLines.slice(i, j + 1)
        const block = blockLines.join("\n")

        // Check if the middle content has reasonable similarity
        // (simple heuristic: at least 50% of non-empty lines should match when trimmed)
        if (blockLines.length === findLines.length) {
          let matchingLines = 0
          let totalNonEmptyLines = 0
          let dissimilar = false

          for (let k = 1; k < blockLines.length - 1; k++) {
            const blockRaw = blockLines[k]
            const findRaw = findLines[k]
            // 行缺失则跳过本轮统计
            if (blockRaw === undefined || findRaw === undefined) continue
            const blockLine = blockRaw.trim()
            const findLine = findRaw.trim()

            if (blockLine.length > 0 || findLine.length > 0) {
              totalNonEmptyLines++
              if (blockLine === findLine) {
                matchingLines++
              } else if (lineDistance(blockLine, findLine) > 0.1) {
                // 这行明显不是同一行文本：说明首尾锚点只是撞上了「同名同签名、
                // 样板行雷同」的另一个函数。继续按比例算下去只会误改别人。
                dissimilar = true
              }
            }
          }

          if (dissimilar) break // 换下一个锚点起点，不接受这个块

          // 相似度阈值与前 7 条匹配器保持一致（0.65），并额外要求至少有一行
          // 高度相似（>=0.9）作为「确实是同一段代码」的锚，否则一律不替换。
          if (totalNonEmptyLines === 0 || (matchingLines / totalNonEmptyLines >= 0.65 && hasCloseLine(blockLines, findLines))) {
            yield block
            break // Only match the first occurrence
          }
        }
        break
      }
    }
  }
}

export function trimDiff(diff: string): string {
  const lines = diff.split("\n")
  const contentLines = lines.filter(
    (line) =>
      (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) &&
      !line.startsWith("---") &&
      !line.startsWith("+++"),
  )

  if (contentLines.length === 0) return diff

  let min = Infinity
  for (const line of contentLines) {
    const content = line.slice(1)
    if (content.trim().length > 0) {
      const match = content.match(/^(\s*)/)
      if (match) min = Math.min(min, (match[1] ?? "").length)
    }
  }
  if (min === Infinity || min === 0) return diff
  const trimmedLines = lines.map((line) => {
    if (
      (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) &&
      !line.startsWith("---") &&
      !line.startsWith("+++")
    ) {
      const prefix = line[0]
      const content = line.slice(1)
      return prefix + content.slice(min)
    }
    return line
  })

  return trimmedLines.join("\n")
}

export function replace(content: string, oldString: string, newString: string, replaceAll = false): string {
  if (oldString === newString) {
    throw new Error("No changes to apply: oldString and newString are identical.")
  }
  if (oldString === "") {
    throw new Error(
      "oldString cannot be empty when editing an existing file. Provide the exact text to replace, or use write for an intentional full-file replacement.",
    )
  }

  let notFound = true

  for (const replacer of [
    SimpleReplacer,
    LineTrimmedReplacer,
    BlockAnchorReplacer,
    WhitespaceNormalizedReplacer,
    IndentationFlexibleReplacer,
    EscapeNormalizedReplacer,
    TrimmedBoundaryReplacer,
    ContextAwareReplacer,
    MultiOccurrenceReplacer,
  ]) {
    for (const search of replacer(content, oldString)) {
      const index = content.indexOf(search)
      if (index === -1) continue
      notFound = false
      if (isDisproportionateMatch(search, oldString)) {
        throw new Error(
          "Refusing replacement because the matched span is much larger than oldString. Re-read the file and provide the full exact oldString for the intended replacement.",
        )
      }
      if (replaceAll) {
        return content.replaceAll(search, newString)
      }
      const lastIndex = content.lastIndexOf(search)
      if (index !== lastIndex) continue
      return content.substring(0, index) + newString + content.substring(index + search.length)
    }
  }

  if (notFound) {
    throw new Error(
      "Could not find oldString in the file. It must match exactly, including whitespace, indentation, and line endings.",
    )
  }
  throw new Error("Found multiple matches for oldString. Provide more surrounding context to make the match unique.")
}

function isDisproportionateMatch(search: string, oldString: string) {
  const oldLines = oldString.split("\n").length
  const searchLines = search.split("\n").length
  if (searchLines >= Math.max(oldLines + 3, oldLines * 2)) return true
  if (oldLines === 1) return false
  return search.trim().length > Math.max(oldString.trim().length + 500, oldString.trim().length * 4)
}
