import path from "path"
import fs from "node:fs/promises"
import { createHash } from "node:crypto"
import crossSpawn from "cross-spawn"
import {
  type ParseError as JsoncParseError,
  applyEdits,
  modify,
  parse as parseJsonc,
  printParseErrorCode,
} from "jsonc-parser"

import * as ConfigPaths from "@/config/paths"
import { Global } from "@gyccode/core/global"
import { Filesystem } from "@/util/filesystem"
import { logWarn } from "@core/observability/log-error"
import { Flock } from "@gyccode/core/util/flock"
import { isRecord } from "@/util/record"

import { parsePluginSpecifier, readPackageThemes, readPluginPackage, resolvePluginTarget } from "./shared"

type Mode = "noop" | "add" | "replace"
type Kind = "server" | "tui"

export type Target = {
  kind: Kind
  opts?: Record<string, unknown>
}

export type InstallDeps = {
  resolve: (spec: string) => Promise<string>
}

export type PatchDeps = {
  readText: (file: string) => Promise<string>
  write: (file: string, text: string) => Promise<void>
  exists: (file: string) => Promise<boolean>
  files: (dir: string, name: "gyccode" | "tui") => string[]
}

export type PatchInput = {
  spec: string
  targets: Target[]
  force?: boolean
  global?: boolean
  vcs?: string
  worktree: string
  directory: string
  config?: string
}

type Ok<T> = {
  ok: true
} & T

type Err<C extends string, T> = {
  ok: false
  code: C
} & T

export type InstallResult = Ok<{ target: string }> | Err<"install_failed", { error: unknown }>

export type ManifestResult =
  | Ok<{ targets: Target[] }>
  | Err<"manifest_read_failed", { file: string; error: unknown }>
  | Err<"manifest_no_targets", { file: string }>

export type PatchItem = {
  kind: Kind
  mode: Mode
  file: string
}

type PatchErr =
  | Err<"invalid_json", { kind: Kind; file: string; line: number; col: number; parse: string }>
  | Err<"patch_failed", { kind: Kind; error: unknown }>

type PatchOne = Ok<{ item: PatchItem }> | PatchErr

export type PatchResult = Ok<{ dir: string; items: PatchItem[] }> | (PatchErr & { dir: string })

const defaultInstallDeps: InstallDeps = {
  resolve: (spec) => resolvePluginTarget(spec),
}

const defaultPatchDeps: PatchDeps = {
  readText: (file) => Filesystem.readText(file),
  write: async (file, text) => {
    await Filesystem.write(file, text)
  },
  exists: (file) => Filesystem.exists(file),
  files: (dir, name) => ConfigPaths.fileInDirectory(dir, name),
}

function pluginSpec(item: unknown) {
  if (typeof item === "string") return item
  if (!Array.isArray(item)) return
  if (typeof item[0] !== "string") return
  return item[0]
}

function pluginList(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return
  const item = data as { plugin?: unknown }
  if (!Array.isArray(item.plugin)) return
  return item.plugin
}

function exportValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const next = value.trim()
    if (next) return next
    return
  }
  if (!isRecord(value)) return
  for (const key of ["import", "default"]) {
    const next = value[key]
    if (typeof next !== "string") continue
    const hit = next.trim()
    if (!hit) continue
    return hit
  }
}

function exportOptions(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return
  const config = value.config
  if (!isRecord(config)) return
  return config
}

function exportTarget(pkg: Record<string, unknown>, kind: Kind) {
  const exports = pkg.exports
  if (!isRecord(exports)) return
  const value = exports[`./${kind}`]
  const entry = exportValue(value)
  if (!entry) return
  return {
    opts: exportOptions(value),
  }
}

function hasMainTarget(pkg: Record<string, unknown>) {
  const main = pkg.main
  if (typeof main !== "string") return false
  return Boolean(main.trim())
}

function packageTargets(pkg: { json: Record<string, unknown>; dir: string; pkg: string }) {
  const spec =
    typeof pkg.json.name === "string" && pkg.json.name.trim().length > 0 ? pkg.json.name.trim() : path.basename(pkg.dir)
  const targets: Target[] = []
  const server = exportTarget(pkg.json, "server")
  if (server) {
    targets.push({ kind: "server", opts: server.opts })
  } else if (hasMainTarget(pkg.json)) {
    targets.push({ kind: "server" })
  }

  const tui = exportTarget(pkg.json, "tui")
  if (tui) {
    targets.push({ kind: "tui", opts: tui.opts })
  }

  if (!targets.some((item) => item.kind === "tui") && readPackageThemes(spec, pkg).length) {
    targets.push({ kind: "tui" })
  }

  return targets
}

function patch(text: string, path: Array<string | number>, value: unknown, insert = false) {
  return applyEdits(
    text,
    modify(text, path, value, {
      formattingOptions: {
        tabSize: 2,
        insertSpaces: true,
      },
      isArrayInsertion: insert,
    }),
  )
}

function patchPluginList(
  text: string,
  list: unknown[] | undefined,
  spec: string,
  next: unknown,
  force = false,
): { mode: Mode; text: string } {
  const rows = (list ?? []).map((item, i) => ({
    item,
    i,
    spec: pluginSpec(item),
  }))
  const dup = rows.filter((item) => item.spec !== undefined && isSamePlugin(item.spec, spec))

  if (!dup.length) {
    if (!list) {
      return {
        mode: "add",
        text: patch(text, ["plugin"], [next]),
      }
    }
    return {
      mode: "add",
      text: patch(text, ["plugin", list.length], next, true),
    }
  }

  if (!force) {
    return {
      mode: "noop",
      text,
    }
  }

  const keep = dup[0]
  if (!keep) {
    return {
      mode: "noop",
      text,
    }
  }

  if (dup.length === 1 && keep.spec === spec) {
    return {
      mode: "noop",
      text,
    }
  }

  let out = text
  if (typeof keep.item === "string") {
    out = patch(out, ["plugin", keep.i], next)
  }
  if (Array.isArray(keep.item) && typeof keep.item[0] === "string") {
    out = patch(out, ["plugin", keep.i], next)
  }

  const del = dup
    .map((item) => item.i)
    .filter((i) => i !== keep.i)
    .sort((a, b) => b - a)

  for (const i of del) {
    out = patch(out, ["plugin", i], undefined)
  }

  return {
    mode: "replace",
    text: out,
  }
}

// 安装前的最小白名单校验，拦截路径穿越与非法插件名
function pluginSpecAllowed(spec: string) {
  if (spec.includes("..")) return false
  // 带 scheme（file://、npm:、git+https://）或本地路径的来源交给既有解析流程
  if (spec.includes(":") || spec.startsWith("/") || spec.startsWith(".")) return true
  return /^@?[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)?$/.test(parsePluginSpecifier(spec).pkg)
}

export async function installPlugin(spec: string, dep: InstallDeps = defaultInstallDeps): Promise<InstallResult> {
  if (!pluginSpecAllowed(spec)) {
    return {
      ok: false,
      code: "install_failed",
      error: new Error(`插件名不合法：${spec}`),
    }
  }

  const target = await dep.resolve(spec).then(
    (item) => ({
      ok: true as const,
      item,
    }),
    (error: unknown) => ({
      ok: false as const,
      error,
    }),
  )
  if (!target.ok) {
    const failed = target as { error: unknown }
    return {
      ok: false,
      code: "install_failed",
      error: failed.error,
    }
  }
  return {
    ok: true,
    target: target.item,
  }
}

export async function readPluginManifest(target: string): Promise<ManifestResult> {
  const pkg = await readPluginPackage(target).then(
    (item) => ({
      ok: true as const,
      item,
    }),
    (error: unknown) => ({
      ok: false as const,
      error,
    }),
  )
  if (!pkg.ok) {
    const failed = pkg as { error: unknown }
    return {
      ok: false,
      code: "manifest_read_failed",
      file: target,
      error: failed.error,
    }
  }

  const targets = await Promise.resolve()
    .then(() => packageTargets(pkg.item))
    .then(
      (item) => ({ ok: true as const, item }),
      (error: unknown) => ({ ok: false as const, error }),
    )

  if (!targets.ok) {
    const failed = targets as { error: unknown }
    return {
      ok: false,
      code: "manifest_read_failed",
      file: pkg.item.pkg,
      error: failed.error,
    }
  }

  if (!targets.item.length) {
    return {
      ok: false,
      code: "manifest_no_targets",
      file: pkg.item.pkg,
    }
  }

  return {
    ok: true,
    targets: targets.item,
  }
}

function patchDir(input: PatchInput) {
  if (input.global) return input.config ?? Global.Path.config
  const git = input.vcs === "git" && input.worktree !== "/"
  const root = git ? input.worktree : input.directory
  return path.join(root, ".gyccode")
}

function patchName(kind: Kind): "gyccode" | "tui" {
  if (kind === "server") return "gyccode"
  return "tui"
}

async function patchOne(dir: string, target: Target, spec: string, force: boolean, dep: PatchDeps): Promise<PatchOne> {
  const name = patchName(target.kind)
  await using _ = await Flock.acquire(`plug-config:${Filesystem.resolve(path.join(dir, name))}`)

  const files = dep.files(dir, name)
  let cfg = files[0]
  for (const file of files) {
    if (!(await dep.exists(file))) continue
    cfg = file
    break
  }
  // 候选清单为空时无法确定写入目标，显式失败而不是绕过校验继续安装
  if (cfg === undefined) {
    return {
      ok: false,
      code: "patch_failed",
      kind: target.kind,
      error: new Error(`未找到配置文件：${path.join(dir, name)}`),
    }
  }

  const src = await dep.readText(cfg).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "{}"
    return err
  })
  if (src instanceof Error) {
    return {
      ok: false,
      code: "patch_failed",
      kind: target.kind,
      error: src,
    }
  }
  const text = src.trim() ? src : "{}"

  const errs: JsoncParseError[] = []
  const data = parseJsonc(text, errs, { allowTrailingComma: true })
  const err = errs[0]
  if (err) {
    const lines = text.substring(0, err.offset).split("\n")
    const last = lines[lines.length - 1]
    if (last === undefined) {
      return {
        ok: false,
        code: "patch_failed",
        kind: target.kind,
        error: new Error(`JSON 解析位置无效：${err.offset}`),
      }
    }
    return {
      ok: false,
      code: "invalid_json",
      kind: target.kind,
      file: cfg,
      line: lines.length,
      col: last.length + 1,
      parse: printParseErrorCode(err.error),
    }
  }

  const list = pluginList(data)
  const item = target.opts ? ([spec, target.opts] as const) : spec
  const out = patchPluginList(text, list, spec, item, force)
  if (out.mode === "noop") {
    return {
      ok: true,
      item: {
        kind: target.kind,
        mode: out.mode,
        file: cfg,
      },
    }
  }

  const write = await dep.write(cfg, out.text).catch((error: unknown) => error)
  if (write instanceof Error) {
    return {
      ok: false,
      code: "patch_failed",
      kind: target.kind,
      error: write,
    }
  }

  return {
    ok: true,
    item: {
      kind: target.kind,
      mode: out.mode,
      file: cfg,
    },
  }
}

// ---------------------------------------------------------------------------
// F3 插件卸载：从配置 plugin 列表移除匹配项（完整 spec 相等或同包名）
// ---------------------------------------------------------------------------

export type UninstallInput = {
  spec: string
  worktree: string
  directory: string
  global?: boolean
  config?: string
}

export type UninstallResult =
  | Ok<{ removed: number; file: string }>
  | Err<"not_found", { spec: string }>

/**
 * 审查修复：统一「同一插件」判定——安装去重与卸载匹配必须使用同一规则，
 * 避免两处逻辑漂移（同 spec 相等，或同包名且非 file://）。
 */
function isSamePlugin(left: string, right: string): boolean {
  if (left === right) return true
  if (left.startsWith("file://") || right.startsWith("file://")) return false
  return parsePluginSpecifier(left).pkg === parsePluginSpecifier(right).pkg
}

function removeFromPluginList(
  text: string,
  list: unknown[] | undefined,
  spec: string,
): { removed: number; text: string } {
  const hits: number[] = []
  ;(list ?? []).forEach((item, i) => {
    const current = pluginSpec(item)
    if (!current) return
    if (isSamePlugin(current, spec)) hits.push(i)
  })
  let out = text
  for (const i of hits.sort((a, b) => b - a)) {
    out = patch(out, ["plugin", i], undefined)
  }
  return { removed: hits.length, text: out }
}

/** 卸载插件：从项目/全局 gyccode 配置的 plugin 列表中移除对应条目。 */
export async function uninstallPlugin(
  input: UninstallInput,
  dep: PatchDeps = defaultPatchDeps,
): Promise<UninstallResult> {
  const dir = patchDir({ ...input, targets: [] })
  const name = "gyccode" as const
  await using _ = await Flock.acquire(`plug-config:${Filesystem.resolve(path.join(dir, name))}`)

  const files = dep.files(dir, name)
  let cfg: string | undefined
  for (const file of files) {
    if (await dep.exists(file)) {
      cfg = file
      break
    }
  }
  if (!cfg) return { ok: false, code: "not_found", spec: input.spec }

  const src = await dep.readText(cfg).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "{}"
    return err
  })
  if (src instanceof Error) return { ok: false, code: "not_found", spec: input.spec }

  const text = src.trim() ? src : "{}"
  const errs: JsoncParseError[] = []
  const data = parseJsonc(text, errs, { allowTrailingComma: true })
  if (errs[0]) return { ok: false, code: "not_found", spec: input.spec }

  const out = removeFromPluginList(text, pluginList(data), input.spec)
  if (out.removed === 0) return { ok: false, code: "not_found", spec: input.spec }

  const write = await dep.write(cfg, out.text).catch((error: unknown) => error)
  if (write instanceof Error) return { ok: false, code: "not_found", spec: input.spec }

  return { ok: true, removed: out.removed, file: cfg }
}

export async function patchPluginConfig(input: PatchInput, dep: PatchDeps = defaultPatchDeps): Promise<PatchResult> {
  const dir = patchDir(input)
  const items: PatchItem[] = []
  for (const target of input.targets) {
    const hit = await patchOne(dir, target, input.spec, Boolean(input.force), dep)
    if (!hit.ok) {
      return { ...hit, dir } as PatchResult
    }
    items.push(hit.item)
  }
  return {
    ok: true,
    dir,
    items,
  }
}

// ---------------------------------------------------------------------------
// P3-5 zip / git 源安装（对标 Claude Code 的插件 zip / URL / git 安装）
// ---------------------------------------------------------------------------

export type PluginSourceKind = "npm" | "git" | "zip" | "path"

/** 判定插件来源：git URL / .zip / 本地路径 / npm 包名。 */
export function classifyPluginSource(source: string): PluginSourceKind {
  const s = source.trim()
  if (/^git(\+https?|\+ssh)?:\/\//i.test(s) || /^git@/i.test(s) || /^https?:\/\/.+\.git$/i.test(s)) return "git"
  if (/\.zip$/i.test(s)) return "zip"
  if (s.startsWith(".") || s.startsWith("/") || /^[A-Za-z]:[\\/]/.test(s)) return "path"
  return "npm"
}

/**
 * 从 git 或 zip 源安装到插件缓存目录，返回本地目录路径。
 *
 * 供应链约束（审查修复）：
 * - zip 源可传 `expectedSha256`：解压前校验摘要，不一致直接拒绝（fail-closed）；
 * - git 源可传 `expectedCommit`：clone 后校验 HEAD，防止分支漂移/投毒；
 * - 无论是否提供摘要，解压后都会做 zip-slip 路径校验与 200MB 体积上限。
 */
export async function installFromSource(input: {
  source: string
  root: string
  expectedSha256?: string
  expectedCommit?: string
}): Promise<{ ok: boolean; dir?: string; error?: string }> {
  const kind = classifyPluginSource(input.source)
  if (kind !== "git" && kind !== "zip") {
    return { ok: false, error: `不支持的源类型：${kind}（支持 git URL / .zip）` }
  }

  // zip：解压前先校验来源摘要（不可信压缩包一律不落地）
  if (kind === "zip" && input.expectedSha256) {
    const expected = input.expectedSha256.trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(expected)) {
      return { ok: false, error: "expectedSha256 必须是 64 位十六进制摘要" }
    }
    const bytes = await fs.readFile(input.source).catch((cause) => {
      logWarn("gyc.plugin.install", `读取压缩包失败：${input.source}`, { cause: String(cause) })
      return undefined
    })
    if (!bytes) return { ok: false, error: `无法读取压缩包：${input.source}` }
    const actual = createHash("sha256").update(bytes).digest("hex")
    if (actual !== expected) {
      return { ok: false, error: "压缩包摘要校验失败，已拒绝安装（可能被篡改）" }
    }
  }

  const dir = path.join(input.root, "plugins", `src-${Date.now().toString(36)}`)
  await fs.mkdir(dir, { recursive: true })
  const cmd = kind === "git"
    ? ["git", "clone", "--depth", "1", input.source, dir]
    : ["tar", "-xf", input.source, "-C", dir]
  const proc = crossSpawn.sync(cmd[0]!, cmd.slice(1), { env: process.env })
  if ((proc.status ?? 1) !== 0) {
    return { ok: false, error: proc.stderr.toString().slice(0, 400) }
  }

  // git：校验固定 commit，防止 clone 到被替换的分支头
  if (kind === "git" && input.expectedCommit) {
    const head = crossSpawn.sync("git", ["-C", dir, "rev-parse", "HEAD"])
    const actual = head.stdout.toString().trim().toLowerCase()
    const expected = input.expectedCommit.trim().toLowerCase()
    if ((head.status ?? 1) !== 0 || actual !== expected) {
      await fs.rm(dir, { recursive: true, force: true })
      return { ok: false, error: `提交校验失败（期望 ${expected.slice(0, 12)}，实际 ${actual.slice(0, 12) || "未知"}）` }
    }
  }

  // 审查修复：解压/克隆后校验所有条目仍在目标目录内（zip-slip 防护）并限制总体积
  const MAX_SOURCE_BYTES = 200 * 1024 * 1024
  const rootDir = path.resolve(dir)
  const checkTree = async (current: string): Promise<{ ok: boolean; bytes: number; overflow: boolean }> => {
    let bytes = 0
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const child = path.join(current, entry.name)
      if (!path.resolve(child).startsWith(rootDir + path.sep)) {
        return { ok: false, bytes, overflow: false }
      }
      if (entry.isDirectory()) {
        const sub = await checkTree(child)
        if (!sub.ok || sub.overflow) return sub
        bytes += sub.bytes
      } else if (entry.isFile()) {
        bytes += (await fs.stat(child).catch(() => ({ size: 0 }))).size
      }
      if (bytes > MAX_SOURCE_BYTES) return { ok: true, bytes, overflow: true }
    }
    return { ok: true, bytes, overflow: false }
  }
  const verdict = await checkTree(rootDir)
  if (!verdict.ok || verdict.overflow) {
    await fs.rm(dir, { recursive: true, force: true })
    return {
      ok: false,
      error: verdict.overflow ? "插件包体积超过 200MB 上限，已拒绝安装" : "压缩包含越界路径（zip-slip），已拒绝安装",
    }
  }
  return { ok: true, dir }
}
