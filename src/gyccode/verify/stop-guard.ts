// 收尾守卫：改完代码但无新鲜验证证据时，给一次有界追问。
// 与 hermes verification_stop 对齐：只做策略判断，绝不自己运行检查。
import path from "path"
import type { VerificationEvent } from "./evidence"

export const MAX_CHANGED_PATHS_IN_NUDGE = 8

// 纯文档/数据扩展名：改动这些不需要跑验证（否则改个 README 也会被追问）。
const NON_CODE_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".rst",
  ".txt",
  ".text",
  ".adoc",
  ".asciidoc",
  ".org",
  ".log",
  ".csv",
  ".tsv",
])
const NON_CODE_FILENAMES = new Set([
  "license",
  "licence",
  "notice",
  "authors",
  "contributors",
  "changelog",
  "codeowners",
])

export interface ChangedPath {
  path: string
  /** 编辑完成时间（epoch ms），用于判断证据是否新鲜 */
  at: number
}

export function isNonCodePath(raw: string): boolean {
  const normalized = String(raw ?? "").trim()
  if (!normalized) return true
  const base = path.basename(normalized).toLowerCase()
  const ext = path.extname(base)
  if (ext) return NON_CODE_EXTENSIONS.has(ext)
  return NON_CODE_FILENAMES.has(base)
}

export interface VerificationDecision {
  nudge: boolean
  /** nudge=false 时的原因，便于调试与测试 */
  reason?: "no-code-change" | "fresh-evidence"
  /** nudge=true 时需要提示的文件（去重、截断） */
  files?: string[]
  /** 最近一次代码编辑时间 */
  latestEditAt?: number
}

/** 验证类证据（任一 kind）在最近一次代码编辑之后即视为新鲜。 */
export function shouldNudgeVerification(input: {
  changedPaths: readonly ChangedPath[]
  evidence: readonly VerificationEvent[]
}): VerificationDecision {
  const codePaths = input.changedPaths.filter((item) => !isNonCodePath(item.path))
  if (codePaths.length === 0) return { nudge: false, reason: "no-code-change" }

  const latestEditAt = codePaths.reduce((max, item) => Math.max(max, item.at), 0)
  const fresh = input.evidence.some((event) => event.kind !== "other" && event.createdAt >= latestEditAt)
  if (fresh) return { nudge: false, reason: "fresh-evidence" }

  const files = [...new Set(codePaths.map((item) => item.path))].slice(0, MAX_CHANGED_PATHS_IN_NUDGE)
  return { nudge: true, files, latestEditAt }
}

export function buildVerificationNudge(files: readonly string[]): string {
  const list = files.length > 0 ? files.map((file) => `- ${file}`).join("\n") : "- （工作区文件）"
  return [
    "你刚刚修改了代码文件，但本轮还没有任何新鲜的验证证据（typecheck / test / build / lint）。",
    "在收尾前请先实际运行验证，让结果进入本轮记录：",
    "",
    list,
    "",
    "建议顺序：先 `bun run typecheck`，再 `bun test`（或本仓库等价的验证命令）。",
    "如果这些改动确实无需验证（例如纯注释/文档），请在回复中明确说明，然后结束。",
  ].join("\n")
}

export interface ToolPartLike {
  type: string
  tool?: string
  state?: {
    input?: Record<string, unknown>
    time?: { start?: number; end?: number }
  }
}

const PATCH_FILE_RE = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/gm

/** 从工具 part 中提取被编辑的文件与时间（edit / write / apply_patch）。 */
export function extractChangedPaths(parts: readonly ToolPartLike[]): ChangedPath[] {
  const out: ChangedPath[] = []
  for (const part of parts) {
    if (part.type !== "tool") continue
    const tool = part.tool
    const input = part.state?.input
    if (!input) continue
    const at = part.state?.time?.end ?? part.state?.time?.start ?? 0
    if (tool === "edit" || tool === "write") {
      const filePath = input.filePath
      if (typeof filePath === "string" && filePath) out.push({ path: filePath, at })
      continue
    }
    if (tool === "apply_patch") {
      const patchText = input.patchText
      if (typeof patchText !== "string") continue
      for (const match of patchText.matchAll(PATCH_FILE_RE)) {
        const filePath = match[1]?.trim()
        if (filePath) out.push({ path: filePath, at })
      }
    }
  }
  return out
}

/**
 * `verify.on_stop` 语义：
 *   true    → 总是开启
 *   false   → 关闭
 *   "auto" / 未配置 → 仅主会话开启（子代理/派生会话关闭，避免噪音）
 */
export function verifyOnStopEnabled(mode: unknown, isPrimary: boolean): boolean {
  if (mode === true) return true
  if (mode === false) return false
  if (mode === "auto" || mode === undefined) return isPrimary
  return false
}
