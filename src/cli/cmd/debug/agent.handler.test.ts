import { test, expect } from "bun:test"
import { parseToolParams } from "./agent.handler"

test("parseToolParams: 标准 JSON 直接解析", () => {
  expect(parseToolParams('{"a": 1, "b": "x"}')).toEqual({ a: 1, b: "x" })
})

test("parseToolParams: 未加引号 key（JS 对象字面量风格）", () => {
  expect(parseToolParams("{a: 1, path: \"/tmp/x\"}")).toEqual({ a: 1, path: "/tmp/x" })
})

test("parseToolParams: 单引号字符串", () => {
  expect(parseToolParams("{msg: 'hello'}")).toEqual({ msg: "hello" })
})

test("parseToolParams: 嵌套对象与数组", () => {
  expect(parseToolParams("{list: [1, 2, 3], cfg: {a: true, b: null}}")).toEqual({
    list: [1, 2, 3],
    cfg: { a: true, b: null },
  })
})

test("parseToolParams: 尾随逗号兼容", () => {
  expect(parseToolParams("{a: 1, b: 2,}")).toEqual({ a: 1, b: 2 })
})

test("parseToolParams: 危险模式被拦截（模板串注入）", () => {
  expect(() => parseToolParams("{a: `${process.env.X}`}")).toThrow(/可疑模式/)
})

test("parseToolParams: 危险模式被拦截（process 访问）", () => {
  expect(() => parseToolParams("{a: process.cwd()}")).toThrow(/可疑模式/)
})

test("parseToolParams: 危险模式被拦截（new Function）", () => {
  expect(() => parseToolParams("{a: (new Function('return 1'))()}")).toThrow(/可疑模式/)
})

test("parseToolParams: 语法错误给出明确指引", () => {
  expect(() => parseToolParams("{a: ???}")).toThrow(/--params 解析失败/)
})

test("parseToolParams: 非对象顶层被拒", () => {
  expect(() => parseToolParams("[1, 2]")).toThrow(/必须是对象/)
})

test("parseToolParams: 空输入返回空对象", () => {
  expect(parseToolParams(undefined)).toEqual({})
  expect(parseToolParams("   ")).toEqual({})
})

test("parseToolParams: 转义序列处理", () => {
  expect(parseToolParams('{msg: "a\\nb"}')).toEqual({ msg: "a\nb" })
  expect(parseToolParams("{msg: 'it\\'s'}")).toEqual({ msg: "it's" })
})

test("parseToolParams: 数字与负数", () => {
  expect(parseToolParams("{a: -1.5, b: 3e2}")).toEqual({ a: -1.5, b: 300 })
})