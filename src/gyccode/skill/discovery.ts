import * as nodePath from "node:path"
import { LayerNode } from "@gyccode/core/effect/layer-node"
import { httpClient, path } from "@gyccode/core/effect/app-node-platform"
import { Effect, Layer, Path, Schema, Context } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient"
import { withTransientReadRetry } from "@/util/effect-http-client"
import { FSUtil } from "@gyccode/core/fs-util"
import { Global } from "@gyccode/core/global"
import { assertPublicHttpUrl, assertPublicResolution, redirectLoop } from "@/security/ssrf"

const skillConcurrency = 4
const fileConcurrency = 8

// 远程 index.json 的字段不可信：name/file 均不得逃逸缓存目录
// （对齐 v2 版 src/core/skill/discovery.ts 的 isSafeSegment/isSafeRelativePath）。
function isSafeSegment(value: string) {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("\0")
  )
}

function isSafeRelativePath(value: string) {
  const segments = value.split("/")
  return (
    value.length > 0 &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    !value.includes("?") &&
    !value.includes("#") &&
    !nodePath.posix.isAbsolute(value) &&
    !nodePath.win32.isAbsolute(value) &&
    segments.every((segment) => segment !== "" && segment !== "." && segment !== "..")
  )
}

class IndexSkill extends Schema.Class<IndexSkill>("IndexSkill")({
  name: Schema.String,
  files: Schema.Array(Schema.String),
  version: Schema.optional(Schema.String),
}) {}

class Index extends Schema.Class<Index>("Index")({
  skills: Schema.Array(IndexSkill),
}) {}

export interface Interface {
  readonly pull: (url: string) => Effect.Effect<string[]>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/SkillDiscovery") {}

const layer: Layer.Layer<Service, never, FSUtil.Service | Path.Path | HttpClient.HttpClient> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const path = yield* Path.Path
    const baseHttp = withTransientReadRetry(yield* HttpClient.HttpClient)
    const cache = path.join(Global.Path.cache, "skills")

    const download = Effect.fn("Discovery.download")(function* (url: string, dest: string) {
      if (yield* fs.exists(dest).pipe(Effect.orDie)) return true

      // P1-5：skill 远程 URL 仅允许 http/https，禁止私网/回环/元数据地址（SSRF）。
      // 复用 security/ssrf：覆盖 IPv6 字面量、127.0.0.0/8、169.254/元数据、DNS rebinding，
      // 并手动跟随重定向逐跳复检，避免 3xx 跳转绕过。
      const parsedUrl = assertPublicHttpUrl(url)
      const publicHost = yield* assertPublicResolution(parsedUrl.hostname).pipe(
        Effect.catch((error) =>
          Effect.logError("skill download url rejected by ssrf", { url, error }).pipe(Effect.as(false)),
        ),
      )
      if (!publicHost) return false

      return yield* redirectLoop(baseHttp, HttpClientRequest.get(url), 5).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.flatMap((res) => res.arrayBuffer),
        Effect.flatMap((body) => fs.writeWithDirs(dest, new Uint8Array(body))),
        Effect.as(true),
        Effect.catch((err) => Effect.logError("failed to download", { url: url, error: err }).pipe(Effect.as(false))),
      )
    })

    const pull = Effect.fn("Discovery.pull")(function* (url: string) {
      const parsedUrl = assertPublicHttpUrl(url)
      const publicHost = yield* assertPublicResolution(parsedUrl.hostname).pipe(
        Effect.catch((error) =>
          Effect.logError("skill url rejected by ssrf guard", { url, error }).pipe(Effect.as(false)),
        ),
      )
      if (!publicHost) return []

      const base = url.endsWith("/") ? url : `${url}/`
      const index = new URL("index.json", base).href
      const host = base.slice(0, -1)

      yield* Effect.logInfo("fetching index", { url: index })

      const data = yield* redirectLoop(baseHttp, HttpClientRequest.get(index).pipe(HttpClientRequest.acceptJson), 5).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Index)),
        Effect.catch((err) =>
          Effect.logError("failed to fetch index", { url: index, error: err }).pipe(Effect.as(null)),
        ),
      )

      if (!data) return []

      for (const skill of data.skills) {
        if (!skill.files.includes("SKILL.md")) {
          yield* Effect.logWarning("skill entry missing SKILL.md", { url: index, skill: skill.name })
        } else if (!isSafeSegment(skill.name) || !skill.files.every((file) => isSafeRelativePath(file))) {
          // 路径穿越防护：拒绝逃逸缓存目录的 name/file，避免远程 index 任意写文件
          yield* Effect.logError("skill entry contains unsafe path, skipped", { url: index, skill: skill.name })
        }
      }
      // 远端 index 可能重复声明同名技能：先按名字去重，避免同一目录被并发的下载/rename 互相破坏
      const seenNames = new Set<string>()
      const list = (data.skills as { name: string; version?: string; files: string[] }[]).filter((skill) => {
        if (!skill.files.includes("SKILL.md")) return false
        if (!isSafeSegment(skill.name) || !skill.files.every((file) => isSafeRelativePath(file))) return false
        if (seenNames.has(skill.name)) return false
        seenNames.add(skill.name)
        return true
      })

      const dirs = yield* Effect.forEach(
        list,
        (skill) =>
          Effect.gen(function* () {
            const root = path.join(cache, skill.name)
            const versionFile = path.join(root, ".gyccode-version")
            const version = skill.version
            const current =
              version === undefined
                ? undefined
                : yield* fs.readFileStringSafe(versionFile).pipe(Effect.catch(() => Effect.succeed(undefined)))

            if (version === undefined || current === version) {
              yield* Effect.forEach(
                skill.files,
                (file) => download(new URL(file, `${host}/${skill.name}/`).href, path.join(root, file)),
                { concurrency: fileConcurrency, discard: true },
              )
            } else {
              const token = crypto.randomUUID()
              const staging = `${root}.tmp-${token}`
              const backup = `${root}.old-${token}`
              yield* Effect.gen(function* () {
                const downloaded = yield* Effect.forEach(
                  skill.files,
                  (file) => download(new URL(file, `${host}/${skill.name}/`).href, path.join(staging, file)),
                  { concurrency: fileConcurrency },
                )
                if (!downloaded.every(Boolean)) return
                if (!(yield* fs.exists(path.join(staging, "SKILL.md")).pipe(Effect.orDie))) return
                yield* fs.writeFileString(path.join(staging, ".gyccode-version"), version)
                yield* Effect.uninterruptible(
                  Effect.gen(function* () {
                    const cached = yield* fs.exists(root).pipe(Effect.orDie)
                    if (cached) yield* fs.rename(root, backup)
                    yield* fs.rename(staging, root).pipe(
                      Effect.catch((error) =>
                        Effect.gen(function* () {
                          if (cached) yield* fs.rename(backup, root).pipe(Effect.ignore)
                          return yield* Effect.fail(error)
                        }),
                      ),
                    )
                    if (cached) yield* fs.remove(backup, { recursive: true, force: true }).pipe(Effect.ignore)
                  }),
                )
              }).pipe(
                Effect.catch((error) => Effect.logError("failed to refresh skill", { skill: skill.name, error })),
                Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
              )
            }
            return (yield* fs.exists(path.join(root, "SKILL.md")).pipe(Effect.orDie)) ? root : null
          }),
        { concurrency: skillConcurrency },
      )

      return dirs.filter((dir): dir is string => dir !== null)
    })

    return Service.of({ pull })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [FSUtil.node, path, httpClient] })

// 自引用命名空间导出：方便模块外部通过 Discovery.Service / Discovery.node 访问
// 与 ./index.ts 的 export * from "./discovery" 配合使用
export * as Discovery from "./discovery"
