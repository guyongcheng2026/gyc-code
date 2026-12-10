import { describe, it, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { eq } from "drizzle-orm"
import { Credential } from "./credential"
import { CredentialTable } from "./credential/sql"
import { Database } from "./database/database"
import { Integration } from "@gyccode/schema/integration"

// 同一 :memory: 实例共享给 Credential.layer 与测试内的裸库断言：
// 两个位置引用同一个 Layer 实例，effect 在一次构建内按引用记忆化，只会建一次库
const dbLayer = Database.testLayer
const testLayer = Layer.merge(Credential.layer.pipe(Layer.provide(dbLayer)), dbLayer)

const run = <A, E>(effect: Effect.Effect<A, E, Credential.Service | Database.Service>): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(effect.pipe(Effect.provide(testLayer))) as Effect.Effect<A, E, never>,
  )

const integrationID = Integration.ID.make("test-integration")

/**
 * P0(b) 验收：SQLite credential 表的机密字段落库必须加密
 * （src/core/credential.ts protectValue/unprotectValue），且解密失败的
 * 条目被丢弃而非把坏密文当明文返回（跨机/跨账户拷贝场景）。
 */
describe("Credential 落盘字段级加密（P0-b 验收）", () => {
  it("create 后密钥密文落库，get 读回明文", async () => {
    const { key, stored } = await run(
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        const info = yield* credentials.create({
          integrationID,
          value: Credential.Key.make({ type: "key", key: "sk-plain-12345" }),
        })
        const { db } = yield* Database.Service
        const row = yield* db
          .select({ value: CredentialTable.value })
          .from(CredentialTable)
          .where(eq(CredentialTable.id, info.id))
          .get()
        return { key: info.value.type === "key" ? info.value.key : "", stored: row }
      }),
    )
    expect(key).toBe("sk-plain-12345")
    expect(stored).toBeDefined()
    if (!stored) throw new Error("credential row not found")
    // 落库的是密文：明文 key 不得出现，且机密字段带加密前缀
    expect(JSON.stringify(stored)).not.toContain("sk-plain-12345")
    expect(
      stored.value.type === "key" &&
        (stored.value.key.startsWith("dpapi.v1:") || stored.value.key.startsWith("fallback.v1:")),
    ).toBe(true)
  })

  it("解密失败的条目被丢弃且不抛出（跨机拷贝场景）", async () => {
    const { got, list } = await run(
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        const info = yield* credentials.create({
          integrationID,
          value: Credential.Key.make({ type: "key", key: "sk-drop-me" }),
        })
        const { db } = yield* Database.Service
        // 模拟跨机拷贝：把密文字段改成无法解密的垃圾密文
        yield* db
          .update(CredentialTable)
          .set({ value: { type: "key", key: "dpapi.v1:AAAA" } })
          .where(eq(CredentialTable.id, info.id))
          .run()
        return { got: yield* credentials.get(info.id), list: yield* credentials.list(integrationID) }
      }),
    )
    expect(got).toBeUndefined()
    expect(list).toHaveLength(0)
  })

  it("update 换值后重新加密落库", async () => {
    const row = await run(
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        const info = yield* credentials.create({
          integrationID,
          value: Credential.Key.make({ type: "key", key: "sk-v1" }),
        })
        yield* credentials.update(info.id, { value: Credential.Key.make({ type: "key", key: "sk-v2" }) })
        const { db } = yield* Database.Service
        return yield* db
          .select({ value: CredentialTable.value })
          .from(CredentialTable)
          .where(eq(CredentialTable.id, info.id))
          .get()
      }),
    )
    expect(row).toBeDefined()
    if (!row) throw new Error("credential row not found")
    expect(JSON.stringify(row)).not.toContain("sk-v2")
    expect(
      row.value.type === "key" &&
        (row.value.key.startsWith("dpapi.v1:") || row.value.key.startsWith("fallback.v1:")),
    ).toBe(true)
  })
})
