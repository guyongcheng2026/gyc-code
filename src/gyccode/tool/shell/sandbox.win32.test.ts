import { describe, expect, it } from "bun:test"
import { spawn } from "node:child_process"
import { createJobForPid, jobObjectSandbox } from "./sandbox.win32"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * P0-5 Windows Job Object 沙箱回归（仅 win32 有意义，非 win32 跳过）。
 *
 * 设计契约：`createJobForPid` 任何失败都返回 null，调用方按无沙箱降级；
 * 绝不把沙箱故障变成 bash 工具崩溃。ping -n 60 用作长生命周期子进程，
 * 确保 terminate/kill 有可结束的目标。
 */

describe("sandbox.win32 createJobForPid", () => {
  it("降级安全：createJobForPid 不抛异常；有效 Job 时 terminate/close 可调用，null 时按常规方式结束子进程", async () => {
    if (process.platform !== "win32") return
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"])
    await sleep(300)
    expect(child.exitCode).toBeNull()

    const job = createJobForPid(child.pid ?? 0)
    // 降级契约：返回 null 或 符合 SandboxJob 接口的对象，绝不抛。
    expect(job === null || (typeof job.terminate === "function" && typeof job.close === "function")).toBe(true)
    if (job) {
      expect(typeof job.terminate()).toBe("boolean")
      job.close()
    }
    // 兜底：常规 kill 确保子进程结束（与 jobObjectSandbox 降级路径一致）
    child.kill()

    const exited = new Promise<boolean>((resolve) => {
      child.on("exit", () => resolve(true))
      setTimeout(() => resolve(false), 3000)
    })
    expect(await exited).toBe(true)
  })
})

describe("sandbox.win32 jobObjectSandbox", () => {
  it("可启动子进程并终结，exitCode 能读到（Job 或降级路径均可）", async () => {
    if (process.platform !== "win32") return
    const sb = jobObjectSandbox()
    const inst = await sb.spawn({
      shell: "cmd.exe",
      command: "/c ping -n 60 127.0.0.1 >nul",
      cwd: process.cwd(),
      env: process.env,
    })
    expect(typeof inst.id).toBe("string")
    expect(inst.kill()).toBe(true)

    let code = inst.exitCode()
    for (let i = 0; i < 30 && code === null; i++) {
      await sleep(100)
      code = inst.exitCode()
    }
    expect(code).not.toBeNull()
  })
})
