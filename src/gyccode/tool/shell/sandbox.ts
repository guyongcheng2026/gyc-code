import { start as backgroundStart, kill as backgroundKill, get as backgroundGet } from "./background"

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
 * 行为与当前 shell 工具完全一致。后续可通过 config 开关切换为 win32 Job Object 实现。 */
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

/** 当前生效的沙箱实现。config.experimental.sandbox 为 true 时（且平台支持）可切换
 * 为 Job Object 实现；默认使用直通，保持现有行为不变。 */
export const sandbox: Sandbox = passthroughSandbox
