import { afterEach, describe, expect, test } from "bun:test"
import { homedir } from "node:os"
import { join } from "node:path"
import { gycHome, gycProfile } from "./gyc-home"

const prev = {
  home: process.env.GYCCODE_MEMORY_HOME,
  profile: process.env.GYCCODE_PROFILE,
}

afterEach(() => {
  if (prev.home === undefined) delete process.env.GYCCODE_MEMORY_HOME
  else process.env.GYCCODE_MEMORY_HOME = prev.home
  if (prev.profile === undefined) delete process.env.GYCCODE_PROFILE
  else process.env.GYCCODE_PROFILE = prev.profile
})

describe("gycHome profile 隔离", () => {
  test("未设置 profile 时与历史一致", () => {
    delete process.env.GYCCODE_MEMORY_HOME
    delete process.env.GYCCODE_PROFILE
    expect(gycProfile()).toBeUndefined()
    expect(gycHome()).toBe(join(homedir(), ".gyc"))
  })

  test("设置 profile 后落到独立子目录", () => {
    delete process.env.GYCCODE_MEMORY_HOME
    process.env.GYCCODE_PROFILE = "work"
    expect(gycProfile()).toBe("work")
    expect(gycHome()).toBe(join(homedir(), ".gyc", "profiles", "work"))
  })

  test("显式 GYCCODE_MEMORY_HOME 优先于 profile", () => {
    process.env.GYCCODE_MEMORY_HOME = "D:\\custom"
    process.env.GYCCODE_PROFILE = "work"
    expect(gycHome()).toBe("D:\\custom")
  })

  test("非法 profile 名被忽略（防路径穿越）", () => {
    delete process.env.GYCCODE_MEMORY_HOME
    process.env.GYCCODE_PROFILE = "../../etc"
    expect(gycProfile()).toBeUndefined()
    expect(gycHome()).toBe(join(homedir(), ".gyc"))

    process.env.GYCCODE_PROFILE = ".."
    expect(gycProfile()).toBeUndefined()

    process.env.GYCCODE_PROFILE = "   "
    expect(gycProfile()).toBeUndefined()
  })
})
