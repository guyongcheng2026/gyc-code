// P4 notebook 结构摘要：cell 类型 / outputs 数 / 首行源码
import { describe, expect, it } from "bun:test"
import { summarizeCells } from "./notebook"

describe("summarizeCells", () => {
  it("输出 cell 索引、类型与首行源码", () => {
    const text = summarizeCells([
      { cell_type: "markdown", source: ["# 标题\n", "正文"] },
      { cell_type: "code", source: ["print(1)\n", "print(2)"] },
    ])
    expect(text).toContain("[0] markdown  # 标题")
    expect(text).toContain("[1] code  print(1)")
  })

  it("标注已有 outputs 数量", () => {
    const text = summarizeCells([
      { cell_type: "code", source: "x = 1", outputs: [{}, {}] },
      { cell_type: "code", source: "y = 2", outputs: [] },
    ])
    expect(text).toContain("[0] code · outputs=2  x = 1")
    expect(text).not.toContain("[1] code · outputs")
  })

  it("缺省 cell_type 按 code 处理，source 缺失不崩", () => {
    const text = summarizeCells([{}, { cell_type: "code" }])
    expect(text).toContain("[0] code")
    expect(text).toContain("[1] code")
  })

  it("首行超长时截断", () => {
    const long = "a".repeat(200)
    const text = summarizeCells([{ cell_type: "code", source: long }])
    expect(text.length).toBeLessThan(120)
  })
})
