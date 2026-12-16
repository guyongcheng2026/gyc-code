import { start as backgroundStart, kill as backgroundKill, get as backgroundGet } from "./background"
import { jobObjectSandbox } from "./sandbox.win32"
import { linuxSandbox } from "./sandbox.linux"
import { macosSandbox } from "./sandbox.macos"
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


