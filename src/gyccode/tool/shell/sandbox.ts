import { start as backgroundStart, kill as backgroundKill, get as backgroundGet } from "./background"
import { jobObjectSandbox } from "./sandbox.win32"
import { linuxSandbox } from "./sandbox.linux"
import { macosSandbox, seatbeltProfile } from "./sandbox.macos"
import { existsSync } from "node:fs"
import which from "which"

/**
 * 沙箱能力探测（安全关键）：只有「开关已开」且「平台隔离真实可用」才算 enforcing。
 *
 * 权限层只应信任 `enforcing`——否则 auto 模式会在**没有真实隔离**的前提下
 * 自动放行 dangerous 命令（隔离承诺不成立）。Windows 的 Job Object 只约束
 * 进程树，不限制文件系统与网络，因此不计入隔离。
 */
export function sandboxStatus(input?: { enabled?: boolean }): {
  enabled: boolean
  available: boolean
  enforcing: boolean
  reason?: string
} {
  const enabled = input?.enabled === true
  if (process.platform === "linux") {
    const available = which.sync("bwrap", { nothrow: true }) !== null
    return {
      enabled,
      available,
      enforcing: enabled && available,
      ...(available ? {} : { reason: "未安装 bubblewrap（bwrap）" }),
    }
  }
  if (process.platform === "darwin") {
    const available = existsSync("/usr/bin/sandbox-exec")
    return {
      enabled,
      available,
      enforcing: enabled && available,
      ...(available ? {} : { reason: "sandbox-exec 不可用" }),
    }
  }
  if (process.platform === "win32") {
    return { enabled, available: true, enforcing: false, reason: "Windows 仅进程树约束，无文件/网络隔离" }
  }
  return { enabled, available: false, enforcing: false, reason: `不支持的平台：${process.platform}` }
}

/** 沙箱执行接口：默认直通模式与现有 background.start 行为等价，不改动任何现有 shell 调用。 */
export interface Sandbox {
  spawn(input: {
    shell: string
    command: string
    cwd: string
    env: NodeJS.ProcessEnv
  }): Promise<{
    readonly id: string
    readonly kill: () => boolean
    readonly exitCode: () => Promise<number | null>
  }>
}

/** 默认直通沙箱：把子进程交给已有后台任务管理器，无 Job Object/容器限制，
 * 行为与当前 shell 工具完全一致。experimental.sandbox 关闭时（默认）等价此行为。 */
export const passthroughSandbox: Sandbox = {
  async spawn(input) {
    const job = backgroundStart(input)
    return {
      id: job.id,
      kill: () => backgroundKill(job.id).ok,
      exitCode: () => Promise.resolve(backgroundGet(job.id)?.exitCode ?? null),
    }
  },
}

/** 按开关创建沙箱实现。
 * - win32：useJobObject 为 true 时使用 Job Object，否则直通。
 * - linux：useJobObject 为 true 时使用 bwrap (bubblewrap) 命名空间沙箱，不可用则直通。
 * - darwin：useJobObject 为 true 时使用 seatbelt (sandbox-exec)，不可用则直通。
 * - 其他平台：始终直通。
 * shell 工具可根据 config.experimental.sandbox 调用此工厂。 */
export const createSandbox = (useJobObject: boolean): Sandbox => {
  // 审查修复：平台分派收敛为映射表，新增平台只需注册一个工厂，避免三处 if 重复
  const factories: Partial<Record<NodeJS.Platform, () => Sandbox>> = {
    win32: jobObjectSandbox,
    linux: linuxSandbox,
    darwin: macosSandbox,
  }
  if (!useJobObject) return passthroughSandbox
  return factories[process.platform]?.() ?? passthroughSandbox
}

export type SandboxSpawnPrefix = { readonly file: string; readonly args: string[] }

/**
 * 把一条 shell 命令包装进平台沙箱（仅在 sandboxStatus().enforcing 为真时调用）。
 * 返回可直接交给 ChildProcess.make 的 file/args；不支持的平台或工具不可用返回 null。
 *
 * 审查修复 P0-2：此前沙箱实现只存在于工厂里、从未被 shell 工具调用，导致
 * auto 模式误以为「已沙箱」而自动放行危险命令，实际执行毫无隔离。
 */
export function sandboxExecPrefix(input: { shell: string; command: string; cwd: string }): SandboxSpawnPrefix | null {
  if (process.platform === "linux") {
    if (which.sync("bwrap", { nothrow: true }) === null) return null
    return {
      file: "bwrap",
      args: [
        "--die-with-parent",
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-uts",
        "--unshare-cgroup",
        "--unshare-net",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--bind",
        input.cwd,
        input.cwd,
        "--",
        input.shell,
        "-c",
        input.command,
      ],
    }
  }
  if (process.platform === "darwin") {
    if (!existsSync("/usr/bin/sandbox-exec")) return null
    return {
      file: "/usr/bin/sandbox-exec",
      args: ["-p", seatbeltProfile({ cwd: input.cwd }), input.shell, "-c", input.command],
    }
  }
  return null
}


