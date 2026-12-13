import { describe, expect, test } from "bun:test"
import { normalizeSelfPrefixedModels } from "./provider"

type TestModel = { id: string; api: { id: string } }

function model(id: string, apiID = id): TestModel {
  return { id, api: { id: apiID } }
}

describe("normalizeSelfPrefixedModels", () => {
  test("把自带 provider 前缀的键归一化为去前缀形式，api.id 保留原值", () => {
    const models: Record<string, TestModel> = { "openrouter/free": model("openrouter/free") }

    normalizeSelfPrefixedModels("openrouter", models)

    expect(Object.keys(models)).toEqual(["free"])
    expect(models.free?.id).toBe("free")
    // 服务端仍认完整 ID，api.id 不能被去掉前缀
    expect(models.free?.api.id).toBe("openrouter/free")
  })

  test("不影响其他厂商的带斜杠模型 ID", () => {
    const models: Record<string, TestModel> = {
      "google/gemma-4-26b-a4b-it:free": model("google/gemma-4-26b-a4b-it:free"),
    }

    normalizeSelfPrefixedModels("openrouter", models)

    expect(Object.keys(models)).toEqual(["google/gemma-4-26b-a4b-it:free"])
  })

  test("非本 provider 前缀不处理", () => {
    const models: Record<string, TestModel> = { "deepseek/chat": model("deepseek/chat") }

    normalizeSelfPrefixedModels("openrouter", models)

    expect(Object.keys(models)).toEqual(["deepseek/chat"])
  })

  test("归一化目标键已被真实模型占用时不覆盖", () => {
    const models: Record<string, TestModel> = {
      free: model("free"),
      "openrouter/free": model("openrouter/free"),
    }

    normalizeSelfPrefixedModels("openrouter", models)

    expect(Object.keys(models).sort()).toEqual(["free", "openrouter/free"])
    expect(models.free?.api.id).toBe("free")
  })

  test("一次性归一化目录里的多个畸形键", () => {
    const models: Record<string, TestModel> = {
      "openrouter/auto": model("openrouter/auto"),
      "openrouter/fusion": model("openrouter/fusion"),
      "openrouter/pareto-code": model("openrouter/pareto-code"),
      "openrouter/free": model("openrouter/free"),
    }

    normalizeSelfPrefixedModels("openrouter", models)

    expect(Object.keys(models).sort()).toEqual(["auto", "free", "fusion", "pareto-code"])
    for (const key of ["auto", "free", "fusion", "pareto-code"]) {
      expect(models[key]?.api.id).toBe(`openrouter/${key}`)
    }
  })
})
