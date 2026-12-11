import path from "path"
import fs from "fs/promises"
import { createHash } from "node:crypto"

import { Schema } from "effect"
import semver from "semver"

import { Global } from "@gyccode/core/global"

export class PluginEntry extends Schema.Class<PluginEntry>("PluginEntry")({
  name: Schema.String,
  version: Schema.String,
  description: Schema.String,
  author: Schema.String,
  repository: Schema.optional(Schema.String),
  keywords: Schema.optional(Schema.Array(Schema.String)),
  /** 发布端提供的包体 sha256 摘要；存在则安装前强校验，不一致拒绝安装。 */
  sha256: Schema.optional(Schema.String),
  /** 发布端签名（非空即视为已签名，安装时标记 signed 供信任策略使用）。 */
  signature: Schema.optional(Schema.String),
}) {}

export interface MarketplaceConfig {
  registry: string  // URL of plugin registry
  cacheDir: string  // Local cache for plugin metadata
}

export const DEFAULT_MARKETPLACE_CONFIG: MarketplaceConfig = {
  // 支持 GYCCODE_PLUGIN_REGISTRY 覆盖（本地测试 / 内网镜像 / 自建域名），默认 GitHub Pages 市场
  registry: process.env.GYCCODE_PLUGIN_REGISTRY ?? "https://guyongcheng2026.github.io/gyc-code/index.json",
  cacheDir: ".gyc/plugins/cache",
}

const REQUEST_TIMEOUT_MS = 10_000

/**
 * F4 安装前完整性校验：
 * - 条目带 sha256 时，包体摘要必须一致，否则拒绝安装（fail-closed）；
 * - 条目带 signature 时标记 signed=true，供上层信任策略分发；
 * - 两者都缺省时放行（向后兼容旧索引），signed=false 如实上报。
 */
export function verifyPackage(
  bytes: Uint8Array,
  entry?: Pick<PluginEntry, "sha256" | "signature">,
): { ok: boolean; signed: boolean } {
  const signed = typeof entry?.signature === "string" && entry.signature.length > 0
  const expected = entry?.sha256?.toLowerCase()
  if (!expected) return { ok: true, signed }
  const actual = createHash("sha256").update(bytes).digest("hex")
  return { ok: actual === expected, signed }
}

export class PluginMarketplace {
  private plugins = new Map<string, PluginEntry>()
  private installed = new Map<string, string>() // name -> version
  private signed = new Map<string, boolean>() // name -> 是否带发布签名

  /** F4 查询某插件是否为已签名分发（未安装/未签名均为 false）。 */
  isSigned(name: string): boolean {
    return this.signed.get(name) === true
  }

  constructor(private config: MarketplaceConfig = DEFAULT_MARKETPLACE_CONFIG) {}

  private decodeIndex = Schema.decodeUnknownSync(Schema.Array(PluginEntry))

  // Base registry URL, e.g. "https://guyongcheng2026.github.io/gyc-code" from ".../index.json"
  private registryBase(): string {
    return this.config.registry.replace(/\/index\.json$/, "")
  }

  // Resolve the local plugin cache dir under the user's gyc data dir.
  private cacheDir(): string {
    return path.isAbsolute(this.config.cacheDir)
      ? this.config.cacheDir
      : path.join(Global.Path.data, this.config.cacheDir)
  }

  async fetchIndex(): Promise<PluginEntry[]> {
    try {
      const res = await fetch(this.config.registry, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (!res.ok) return []
      const data = await res.json()
      const list = this.decodeIndex(data)
      // Merge into the in-memory index, don't wipe existing entries.
      for (const meta of list) {
        this.plugins.set(meta.name, meta)
      }
      return Array.from(list)
    } catch {
      // Network / parse errors are non-fatal: return an empty index.
      return []
    }
  }

  search(query: string): PluginEntry[] {
    const lower = query.toLowerCase()
    return Array.from(this.plugins.values()).filter(
      p =>
        p.name.toLowerCase().includes(lower) ||
        p.description.toLowerCase().includes(lower) ||
        p.keywords?.some(k => k.toLowerCase().includes(lower)),
    )
  }

  async install(name: string, version?: string): Promise<{ success: boolean; path: string }> {
    try {
      const target = version ?? this.installed.get(name) ?? (await this.latestVersion(name))
      if (!target) return { success: false, path: "" }

      const url = `${this.registryBase()}/pkg/${encodeURIComponent(name)}/${encodeURIComponent(target)}.tgz`
      const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
      if (!res.ok) return { success: false, path: "" }

      const bytes = new Uint8Array(await res.arrayBuffer())
      // F4 完整性校验：索引带 sha256 时必须一致，不一致拒绝落盘（fail-closed）
      const verdict = verifyPackage(bytes, this.plugins.get(name))
      if (!verdict.ok) return { success: false, path: "" }

      const dir = this.cacheDir()
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(dir, `${name}-${target}.tgz`), bytes)

      this.installed.set(name, target)
      this.signed.set(name, verdict.signed)
      return { success: true, path: dir }
    } catch {
      return { success: false, path: "" }
    }
  }

  async update(name: string): Promise<{ success: boolean; from: string; to: string }> {
    const from = this.installed.get(name)
    if (!from) return { success: false, from: "", to: "" }

    await this.fetchIndex()
    const latest = this.plugins.get(name)?.version
    if (!latest || !semver.valid(from) || !semver.valid(latest) || !semver.gt(latest, from)) {
      return { success: false, from, to: "" }
    }

    const result = await this.install(name, latest)
    return { success: result.success, from, to: result.success ? latest : "" }
  }

  listInstalled(): string[] {
    return Array.from(this.installed.keys())
  }

  private async latestVersion(name: string): Promise<string | undefined> {
    if (!this.plugins.has(name)) await this.fetchIndex()
    return this.plugins.get(name)?.version
  }
}
