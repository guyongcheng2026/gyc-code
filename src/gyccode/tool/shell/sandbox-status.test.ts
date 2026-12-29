// 安全：沙箱能力探测——只有真实隔离才算 enforcing，权限层据此决定是否自动放行
import { describe, expect, it } from "bun:test"
import { sandboxExecPrefix, sandboxStatus } from "./sandbox"

describe("sandboxStatus", () => {
  it("开关关闭时一律不 enforcing", () => {
    const s = sandboxStatus({ enabled: false })
    expect(s.enabled).toBe(false)
    expect(s.enforcing).toBe(false)
  })

  it("开关开启时 enforcing 仅在「真实隔离可用且非 win32」时为真", () => {
    const s = sandboxStatus({ enabled: true })
    expect(s.enabled).toBe(true)
    // win32 的 Job Object 只约束进程树，不算隔离
    expect(s.enforcing).toBe(s.available && process.platform !== "win32")
  })

  it("Windows 仅进程树约束，不计入隔离（enforcing 恒为假）", () => {
    if (process.platform !== "win32") return
    const s = sandboxStatus({ enabled: true })
    expect(s.available).toBe(true)
    expect(s.enforcing).toBe(false)
    expect(s.reason ?? "").toContain("Windows")
  })

  it("缺省参数等价于关闭", () => {
    expect(sandboxStatus().enforcing).toBe(false)
  })
})

describe("sandboxExecPrefix", () => {
  it("Windows 无隔离能力时返回 null", () => {
    if (process.platform !== "win32") return
    expect(sandboxExecPrefix({ shell: "cmd.exe", command: "echo hi", cwd: process.cwd() })).toBeNull()
  })

  it("返回的 file/args 携带原始 shell 与命令（平台工具可用时）", () => {
    const prefix = sandboxExecPrefix({ shell: "/bin/sh", command: "echo hi", cwd: process.cwd() })
    if (prefix === null) return
    expect(prefix.file.length).toBeGreaterThan(0)
    expect(prefix.args.join(" ")).toContain("echo hi")
    expect(prefix.args.join(" ")).toContain("/bin/sh")
  })
})
