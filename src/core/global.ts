import path from "path"
import { mkdirSync } from "node:fs"
import { xdgData, xdgCache, xdgConfig, xdgState } from "xdg-basedir"
import os from "os"
import { Context, Effect, Layer } from "effect"
import { Flock } from "./util/flock"
import { Flag } from "./flag/flag"
import { makeGlobalNode } from "./effect/app-node"

const app = "gyccode"
const data = path.join(xdgData!, app)
const cache = path.join(xdgCache!, app)
const config = path.join(xdgConfig!, app)
const tmp = path.join(os.tmpdir(), app)

const paths = {
  get home() {
    return process.env.GYCCODE_TEST_HOME ?? os.homedir()
  },
  data,
  bin: path.join(cache, "bin"),
  log: path.join(data, "log"),
  repos: path.join(data, "repos"),
  cache,
  config,
  get state() {
    return path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), app)
  },
  tmp,
}

export const Path = paths

Flock.setGlobal({ state: paths.state })

// 惰性目录初始化：各模块在 import 期只引用路径常量，不自动创建目录。
// 真正的目录创建由 ensureDirs() 在服务实例化时（make()）或首次需要时调用，
// 避免 `gyc --version` 这类瞬时命令付出不必要的 syscall。
export function ensureDirs(): void {
  for (const dir of [Path.data, Path.config, Path.state, Path.tmp, Path.log, Path.bin, Path.repos]) {
    mkdirSync(dir, { recursive: true })
  }
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/Global") {}

export interface Interface {
  readonly home: string
  readonly data: string
  readonly cache: string
  readonly config: string
  readonly state: string
  readonly tmp: string
  readonly bin: string
  readonly log: string
  readonly repos: string
}

export function make(input: Partial<Interface> = {}): Interface {
  ensureDirs()
  return {
    home: Path.home,
    data: Path.data,
    cache: Path.cache,
    config: Flag.GYCCODE_CONFIG_DIR ?? Path.config,
    state: Path.state,
    tmp: Path.tmp,
    bin: Path.bin,
    log: Path.log,
    repos: Path.repos,
    ...input,
  }
}

const layer = Layer.effect(
  Service,
  Effect.sync(() => Service.of(make())),
)

export const node = makeGlobalNode({ service: Service, layer: layer, deps: [] })

export const layerWith = (input: Partial<Interface>) =>
  Layer.effect(
    Service,
    Effect.sync(() => Service.of(make(input))),
  )

export * as Global from "./global"
