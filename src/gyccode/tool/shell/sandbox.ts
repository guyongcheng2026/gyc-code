import { start as backgroundStart, kill as backgroundKill, get as backgroundGet } from "./background"
import { jobObjectSandbox } from "./sandbox.win32"
import { linuxSandbox } from "./sandbox.linux"
import { macosSandbox } from "./sandbox.macos"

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
  if (process.platform === "win32") return useJobObject ? jobObjectSandbox() : passthroughSandbox
  if (process.platform === "linux") return useJobObject ? linuxSandbox() : passthroughSandbox
  if (process.platform === "darwin") return useJobObject ? macosSandbox() : passthroughSandbox
  return passthroughSandbox
}


