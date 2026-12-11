// macOS seatbelt 沙箱：用系统自带的 sandbox-exec 限制子进程的写范围与网络。
// 与 win32（Job Object）/ linux（bubblewrap）保持一致的降级语义：
// sandbox-exec 不可用或启动失败时回退直通，绝不因为沙箱问题阻断 shell 工具。
import { existsSync } from "node:fs"
import { start as backgroundStart, kill as backgroundKill, get as backgroundGet } from "./background"
import type { Sandbox } from "./sandbox"

const SANDBOX_EXEC = "/usr/bin/sandbox-exec"

/** 直通实现（与 sandbox.ts 的 passthroughSandbox 行为一致；此处内联避免循环依赖）。 */
const passthrough: Sandbox = {
  async spawn(input) {
    const job = backgroundStart(input)
    return {
      id: job.id,
      kill: () => backgroundKill(job.id).ok,
      exitCode: () => Promise.resolve(backgroundGet(job.id)?.exitCode ?? null),
    }
  },
}

/**
 * 构造 seatbelt 策略文本：
 * - 默认允许读取与常规系统调用（保证构建/测试可用）；
 * - 拒绝一切写操作，仅放行工作目录与临时目录；
 * - 拒绝网络外联（模型驱动的命令不应偷偷联网，需要时用户显式关闭沙箱）。
 */
export function seatbeltProfile(input: { cwd: string }): string {
  const cwd = input.cwd.replace(/\\/g, "/").replace(/"/g, '\\"')
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* (subpath "${cwd}") (subpath "/tmp") (subpath "/private/tmp") (subpath "/private/var/folders"))`,
    "(deny network*)",
  ].join("\n")
}

/** macOS 沙箱实现：包装 sandbox-exec；二进制缺失时返回直通实现。 */
export const macosSandbox = (): Sandbox => {
  if (!existsSync(SANDBOX_EXEC)) return passthrough
  return {
    async spawn(input) {
      const profile = seatbeltProfile({ cwd: input.cwd })
      const job = backgroundStart({
        ...input,
        command: `${SANDBOX_EXEC} -p ${JSON.stringify(profile)} ${input.shell} -c ${JSON.stringify(input.command)}`,
        shell: "/bin/sh",
      })
      return {
        id: job.id,
        kill: () => backgroundKill(job.id).ok,
        exitCode: () => Promise.resolve(backgroundGet(job.id)?.exitCode ?? null),
      }
    },
  }
}
