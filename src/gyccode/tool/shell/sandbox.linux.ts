// Linux 沙箱：利用 bubblewrap (bwrap) 创建受限命名空间（mount/pid/network/ipc/uts/cgroup）。
// bwrap 是 Linux 上轻量级容器化工具（bubblewrap 项目），无需 root 即可在用户命名空间内
// 运行子进程。若系统未安装 bwrap，自动回退 passthrough，保持现有行为不变。
// experimental.sandbox 为 true 时（且平台为 linux）启用。
import { spawn, spawnSync } from "child_process"
import type { Sandbox } from "./sandbox"

const BWRAP = "bwrap"

// 检查 bwrap 是否可用。
function isBwrapAvailable(): boolean {
  try {
    spawnSync(BWRAP, ["--help"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

const HAS_BWRAP = isBwrapAvailable()

interface LinuxSandboxOptions {
  /** 额外只读挂载的源路径（会被挂载为 ro）。 */
  readonly readonlyPaths?: ReadonlyArray<string>
  /** 额外读写挂载的源路径。 */
  readonly readWritePaths?: ReadonlyArray<string>
  /** 是否禁用网络（unshare net）。 */
  readonly noNetwork?: boolean
  /** 最大活跃进程数（ulimit -p 等效）。 */
  readonly maxProcesses?: number
}

export const linuxSandbox = (options: LinuxSandboxOptions = {}): Sandbox => {
  const { readonlyPaths = [], readWritePaths = [], noNetwork = true, maxProcesses } = options

  const buildArgs = (command: string, cwd: string): string[] => {
    const args: string[] = []
    args.push("--die-with-parent")
    args.push("--unshare-pid")
    args.push("--unshare-ipc")
    args.push("--unshare-uts")
    args.push("--unshare-cgroup")
    if (noNetwork) args.push("--unshare-net")
    // 新的 devtmpfs，避免访问宿主机设备。
    args.push("--dev", "/dev")
    // 新的 proc，仅可见当前命名空间内的进程。
    args.push("--proc", "/proc")
    // 只读挂载。
    for (const p of readonlyPaths) args.push("--ro-bind", p, p)
    // 读写挂载。
    for (const p of readWritePaths) args.push("--rw-bind", p, p)
    // 当前工作目录只读（如需写入，应通过 readWritePaths 显式声明）。
    args.push("--ro-bind", cwd, cwd)
    if (maxProcesses !== undefined) args.push("--pid-max", String(maxProcesses))
    args.push("--", "sh", "-c", command)
    return args
  }

  return {
    async spawn(input) {
      if (!HAS_BWRAP) {
        // bwrap 不可用，回退 passthrough。
        const { start, kill, get } = await import("./background")
        const job = start(input)
        return {
          id: `linux_passthrough_${job.id}`,
          kill: () => kill(job.id).ok,
          exitCode: () => Promise.resolve(get(job.id)?.exitCode ?? null),
        }
      }
      const args = buildArgs(input.command, input.cwd)
      const proc = spawn(BWRAP, args, {
        cwd: input.cwd,
        env: input.env,
        stdio: ["pipe", "pipe", "pipe"],
      })
      if (!proc.pid) throw new Error("bwrap spawn failed: no pid")
      return {
        id: `linux_bwrap_${proc.pid}`,
        kill: () => {
          try {
            proc.kill("SIGTERM")
            return true
          } catch {
            return false
          }
        },
        exitCode: () =>
          new Promise((resolve) => {
            proc.on("exit", (code) => resolve(code ?? null))
          }),
      }
    },
  }
}
