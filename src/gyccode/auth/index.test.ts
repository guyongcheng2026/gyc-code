import { describe, it, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { Api, AuthError, Service as AuthService, layer as authLayer } from "./index"
import { Global } from "@gyccode/core/global"
import { FSUtil } from "@gyccode/core/fs-util"
import { Credential } from "@gyccode/core/credential"

// 与 auth/index.ts:14 相同的路径推导，仅用作内存桩的 Map 键，不触碰真实文件
const authFile = path.join(Global.Path.data, "auth.json")

/**
 * P0-b 验收：auth.json 整文件密文包裹。
 *
 * 真实文件路径（Global.Path.data/auth.json）指向谷总本机凭据目录，测试绝不触碰：
 * FSUtil 用内存 Map 桩承接 readJson/writeJson，Credential.Service 用记录桩，
 * 断言「set() 写出的内容是密文」「all() 能把密文读回明文」「历史明文文件平滑迁移」。
 * 桩语义与真实 FSUtil 对齐（fs-util.ts:101-114）：writeJson 存 stringify 前的值，
 * readJson 返回 parse 后的值——对字符串两者恒等，密文 round-trip 因此成立。
 */
function makeHarness() {
  const files = new Map<string, unknown>()
  const createdCredentials: Array<{ integrationID: string; key: string | undefined }> = []
  let lastWrite: { path: string; data: unknown } | undefined

  const fsysStub = Layer.succeed(
    FSUtil.Service,
    {
      readJson: (p: string) =>
        files.has(p) ? Effect.succeed(files.get(p)) : Effect.fail(new Error(`ENOENT: ${p}`)),
      writeJson: (p: string, data: unknown) => {
        lastWrite = { path: p, data }
        files.set(p, data)
        return Effect.succeed(undefined)
      },
    } as never,
  )

  const credentialImpl: Partial<Credential.Interface> = {
    all: () => Effect.succeed([]),
    list: () => Effect.succeed([]),
    get: () => Effect.succeed(undefined),
    create: (input) => {
      createdCredentials.push({
        integrationID: input.integrationID,
        key: input.value.type === "key" ? input.value.key : undefined,
      })
      return Effect.succeed(
        new Credential.Info({
          id: Credential.ID.create(),
          integrationID: input.integrationID,
          label: input.label ?? "default",
          value: input.value,
        }),
      )
    },
    update: () => Effect.void,
    remove: () => Effect.void,
  }

  const testLayer = authLayer.pipe(
    Layer.provide(fsysStub),
    Layer.provide(Layer.succeed(Credential.Service, credentialImpl as never)),
  )

  return { files, createdCredentials, lastWrite: () => lastWrite, testLayer }
}

const run = <A>(effect: Effect.Effect<A, AuthError, AuthService>, layer: Layer.Layer<AuthService>): Promise<A> =>
  Effect.runPromise(Effect.scoped(effect.pipe(Effect.provide(layer))))

describe("Auth auth.json 整文件密文包裹（P0-b 验收）", () => {
  it("set 后落盘为密文，且明文 key 不同步进 credential 桩以外的任何明文位置", async () => {
    const h = makeHarness()
    await run(
      Effect.gen(function* () {
        const auth = yield* AuthService
        yield* auth.set("openai/", new Api({ type: "api", key: "sk-live-999" }))
      }),
      h.testLayer,
    )
    const written = h.lastWrite()
    expect(written).toBeDefined()
    expect(typeof written!.data).toBe("string")
    const cipher = String(written!.data)
    // 密文落盘：带加密前缀，明文 key 不出现
    expect(cipher.startsWith("dpapi.v1:") || cipher.startsWith("fallback.v1:")).toBe(true)
    expect(cipher).not.toContain("sk-live-999")
    // api 类型凭据同步写入 credential 表（集成 ID 已做尾斜杠归一化）
    expect(h.createdCredentials).toHaveLength(1)
    expect(h.createdCredentials[0]?.integrationID).toBe("openai")
    expect(h.createdCredentials[0]?.key).toBe("sk-live-999")
  })

  it("all() 把密文读回明文（round-trip）", async () => {
    const h = makeHarness()
    const all = await run(
      Effect.gen(function* () {
        const auth = yield* AuthService
        yield* auth.set("openai", new Api({ type: "api", key: "sk-live-999" }))
        return yield* auth.all()
      }),
      h.testLayer,
    )
    const entry = all["openai"]
    if (!entry || entry.type !== "api") throw new Error(`expected api entry, got: ${String(entry?.type)}`)
    expect(entry.key).toBe("sk-live-999")
  })

  it("历史明文 JSON 文件可读（平滑迁移，无需手工转换）", async () => {
    const h = makeHarness()
    // 真实场景：旧版 auth.json 是明文 JSON 对象，readJson 解析后得 object
    h.files.set(authFile, { legacy: { type: "api", key: "sk-old" } })
    const all = await run(
      Effect.gen(function* () {
        const auth = yield* AuthService
        return yield* auth.all()
      }),
      h.testLayer,
    )
    const entry = all["legacy"]
    if (!entry || entry.type !== "api") throw new Error(`expected legacy api entry, got: ${String(entry?.type)}`)
    expect(entry.key).toBe("sk-old")
  })

  it("密文无法解密时 all() 返回 AuthError（绝不降级空表，防 set 覆写清空其它凭据）", async () => {
    const h = makeHarness()
    h.files.set(authFile, "dpapi.v1:garbage-not-a-real-blob")
    // 守卫失效时这里是缺陷崩溃（runPromise 拒绝）→ outcome.failed 为 false，断言即失败；
    // 守卫生效时类型化错误被 Effect.catch 捕获为标记值
    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const auth = yield* AuthService
          return yield* auth.all()
        }).pipe(
          Effect.provide(h.testLayer),
          Effect.catch((error: AuthError) => Effect.succeed({ failed: true as const, error })),
        ),
      ),
    ).catch(() => ({ failed: false as const, defect: "crashed" }))
    expect(outcome.failed).toBe(true)
    if (outcome.failed) expect(outcome.error).toBeInstanceOf(AuthError)
  })
})
