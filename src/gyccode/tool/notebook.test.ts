import { describe, expect, it } from "bun:test"
import { parseCellId, sourceToString, stringToSource } from "./notebook"

describe("sourceToString", () => {
  it("undefined 返回空串", () => {
    expect(sourceToString(undefined)).toBe("")
  })
  it("字符串原样返回", () => {
    expect(sourceToString("hello\nworld")).toBe("hello\nworld")
  })
  it("字符串数组拼接", () => {
    expect(sourceToString(["a\n", "b"])).toBe("a\nb")
  })
})

describe("stringToSource", () => {
  it("空串返回空数组", () => {
    expect(stringToSource("")).toEqual([])
  })
  it("多行按行拆分，末尾不带换行符", () => {
    expect(stringToSource("a\nb\nc")).toEqual(["a\n", "b\n", "c"])
  })
  it("单行不带换行符", () => {
    expect(stringToSource("hello")).toEqual(["hello"])
  })
})

describe("parseCellId", () => {
  it("cell-N 解析为数字索引", () => {
    expect(parseCellId("cell-0")).toBe(0)
    expect(parseCellId("cell-5")).toBe(5)
    expect(parseCellId("cell-10")).toBe(10)
  })
  it("非 cell-N 格式返回 undefined", () => {
    expect(parseCellId("abc")).toBeUndefined()
    expect(parseCellId("cell-")).toBeUndefined()
    expect(parseCellId("")).toBeUndefined()
    expect(parseCellId("cell-5-extra")).toBeUndefined()
  })
})
