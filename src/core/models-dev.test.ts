import { describe, expect, it } from "bun:test"
import { Flag } from "./flag/flag"
import { ModelV2 } from "./model"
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
  })
})
