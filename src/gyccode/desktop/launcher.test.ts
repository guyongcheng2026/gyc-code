// H3 桌面启动器纯逻辑：URL 构造 / 端口选择 / 健康检查
import { describe, expect, it } from "bun:test"
import { isHealthy, pickPort, resolveDesktopUrl, SHUTDOWN_STEPS } from "./launcher"

describe("desktop launcher", () => {
  it("无密码时返回基础地址", () => {
    expect(resolveDesktopUrl({ host: "127.0.0.1", port: 4096 })).toBe("http://127.0.0.1:4096")
  })

  it("有密码时以 query 编码传递", () => {
    const url = resolveDesktopUrl({ host: "127.0.0.1", port: 4096, password: "a b&c" })
    expect(url).toBe("http://127.0.0.1:4096/?password=a%20b%26c")
  })

  it("端口空闲时直接使用", () => {
    expect(pickPort(4096, new Set())).toBe(4096)
  })

  it("端口被占用时向后探测", () => {
    expect(pickPort(4096, new Set([4096, 4097]))).toBe(4098)
  })

  it("邻近端口全占用时抛错", () => {
    const taken = new Set<number>()
    for (let p = 4096; p <= 4116; p += 1) taken.add(p)
    expect(() => pickPort(4096, taken)).toThrow()
  })

  it("非法端口抛错", () => {
    expect(() => pickPort(0, new Set())).toThrow()
    expect(() => pickPort(70000, new Set())).toThrow()
  })

  it("健康检查只认 healthy === true", () => {
    expect(isHealthy({ healthy: true })).toBe(true)
    expect(isHealthy({ healthy: false })).toBe(false)
    expect(isHealthy({ status: "ok" })).toBe(false)
    expect(isHealthy(null)).toBe(false)
  })

  it("退出步骤顺序固定", () => {
    expect(SHUTDOWN_STEPS).toEqual(["stop-serve", "flush-state", "release-single-instance"])
  })
})
