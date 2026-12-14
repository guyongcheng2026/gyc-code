import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { Flag } from "./flag/flag"
import { ModelV2 } from "./model"
import { ModelsDev } from "./models-dev"
import { MODELS_DEV_SNAPSHOT } from "./models-dev-snapshot"

describe("models-dev", () => {
  describe("Flag", () => {
    it("GYCCODE_DISABLE_MODELS_FETCH 默认 false", () => {
      expect(Flag.GYCCODE_DISABLE_MODELS_FETCH).toBe(false)
    })
    it("GYCCODE_DISABLE_OBSERVABILITY 默认 false", () => {
      expect(Flag.GYCCODE_DISABLE_OBSERVABILITY).toBe(false)
    })
  })

  describe("ModelV2.parse", () => {
    it("解析 provider/model 格式", () => {
      const { providerID, modelID } = ModelV2.parse("deepseek/deepseek-flash")
      expect(String(providerID)).toBe("deepseek")
      expect(String(modelID)).toBe("deepseek-flash")
    })
  })

  describe("models-dev-snapshot", () => {
    it("快照非空且包含已知 provider", () => {
      const keys = Object.keys(MODELS_DEV_SNAPSHOT)
      expect(keys.length).toBeGreaterThan(0)
      expect("zhipuai" in MODELS_DEV_SNAPSHOT).toBe(true)
    })

    it("快照能被运行时同一套 Schema 完整解码", () => {
      // loadSnapshot 用的就是这条解码路径：任一模型缺必填字段都会让整份快照
      // 解码失败，离线启动时 disk → snapshot 兜底整体失效（模型目录为空）。
      // 历史上 azure 的 embedding/router 模型缺 temperature 正是这样炸的。
      const decoded = Schema.decodeUnknownSync(Schema.Record(Schema.String, ModelsDev.Provider))(
        MODELS_DEV_SNAPSHOT,
      )
      expect(Object.keys(decoded).length).toBe(Object.keys(MODELS_DEV_SNAPSHOT).length)
    })

    it("快照含 DeepSeek 与自有网关（离线时免费模型仍可用）", () => {
      expect("deepseek" in MODELS_DEV_SNAPSHOT).toBe(true)
      expect("opencode" in MODELS_DEV_SNAPSHOT).toBe(true)
    })
  })
})
