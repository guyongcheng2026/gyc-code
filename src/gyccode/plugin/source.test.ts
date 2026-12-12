// P3-5 插件来源判定：npm / git / zip / 本地路径
import { describe, expect, it } from "bun:test"
import { classifyPluginSource } from "./install"

describe("classifyPluginSource", () => {
  it("识别 git URL（https/git@/ssh/.git 结尾）", () => {
    expect(classifyPluginSource("https://github.com/x/y.git")).toBe("git")
    expect(classifyPluginSource("git@github.com:x/y.git")).toBe("git")
    expect(classifyPluginSource("git+ssh://git@host/x")).toBe("git")
  })

  it("识别 zip 与本地路径", () => {
    expect(classifyPluginSource("./plugins/demo.zip")).toBe("zip")
    expect(classifyPluginSource("C:\\plugins\\demo.zip")).toBe("zip")
    expect(classifyPluginSource("./plugins/demo")).toBe("path")
    expect(classifyPluginSource("/opt/plugins/demo")).toBe("path")
  })

  it("其余视为 npm 包名", () => {
    expect(classifyPluginSource("gyc-plugin-demo")).toBe("npm")
    expect(classifyPluginSource("@scope/plugin")).toBe("npm")
  })
})
