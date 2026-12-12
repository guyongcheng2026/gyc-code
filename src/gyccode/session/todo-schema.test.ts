// 一致性守卫：SessionTodo 的数据模型必须只有一处定义（防止两个适配器各自漂移）
import { describe, expect, it } from "bun:test"
import { Info as SchemaInfo } from "@gyccode/schema/session-todo"
import { Info as GycInfo } from "./todo"

describe("SessionTodo 数据模型单一来源", () => {
  it("gyccode 适配器的 Info 就是 schema 模块的 Info", () => {
    expect(GycInfo).toBe(SchemaInfo as unknown as typeof GycInfo)
  })
})
