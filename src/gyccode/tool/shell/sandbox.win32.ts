// Windows 作业对象（Job Object）沙箱：将 bash/tool 子进程放入作业对象，
// 句柄关闭时随作业一并终止子进程树，并可选限制内存/活跃进程数。
// experimental.sandbox 为 true 时（且平台为 win32）启用，否则等价 passthrough。
// 默认关闭，保持现有行为不变。

import koffi from "koffi"
import type { Sandbox } from "./sandbox"

const kernel32 = koffi.load("kernel32.dll")
const CreateJobObjectW = kernel32.func("CreateJobObjectW", "pointer", ["pointer", "string"])
const AssignProcessToJobObject = kernel32.func("AssignProcessToJobObject", "bool", ["pointer", "int32"])
const SetInformationJobObject = kernel32.func("SetInformationJobObject", "bool", ["pointer", "int32", "buffer", "uint32"])
const TerminateJobObject = kernel32.func("TerminateJobObject", "bool", ["pointer", "uint32"])
const CloseHandle = kernel32.func("CloseHandle", "bool", ["pointer"])

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
const JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008
const JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x00000100
const JobObjectBasicLimitInformation = 2

// BasicLimitInformation（64 位）：16B 两个时间限制 + LimitFlags(u32) + 最小/最大工作集(each size_t) +
// ActiveProcessLimit(u32) + Affinity(size_t) + PriorityClass(u32) + SchedulingClass(u32)。
// 仅置 LimitFlags 与 ActiveProcessLimit，其余零。
function buildLimitInfo(limitFlags: number, activeProcessLimit?: number): ArrayBuffer {
  const buf = new ArrayBuffer(48)
  const view = new DataView(buf)
  view.setUint32(16, limitFlags, true) // LimitFlags 偏移 16
  if (activeProcessLimit !== undefined) view.setUint32(32, activeProcessLimit, true) // ActiveProcessLimit 偏移 32
  return buf
}

interface JobObjectSandboxOptions {
  readonly memoryLimitBytes?: number
  readonly activeProcessLimit?: number
}

export const jobObjectSandbox = (options: JobObjectSandboxOptions = {}): Sandbox => {
  const { memoryLimitBytes, activeProcessLimit } = options
  let limitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  if (activeProcessLimit !== undefined) limitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS
  if (memoryLimitBytes !== undefined) limitFlags |= JOB_OBJECT_LIMIT_PROCESS_MEMORY

  return {
    async spawn(input) {
      const job = CreateJobObjectW(null, null)
      if (!job || job === 0) throw new Error("CreateJobObjectW failed")
      const limitInfo = buildLimitInfo(limitFlags, activeProcessLimit)
      // MaximumWorkingSetSize 偏移 24（size_t，8 字节）
      if (memoryLimitBytes !== undefined) {
        new DataView(limitInfo).setBigUint64(24, BigInt(memoryLimitBytes), true)
      }
      const ok = SetInformationJobObject(job, JobObjectBasicLimitInformation, limitInfo, limitInfo.byteLength)
      if (!ok) {
        CloseHandle(job)
        throw new Error("SetInformationJobObject failed")
      }
      const assigned = AssignProcessToJobObject(job, process.pid)
      if (!assigned) {
        TerminateJobObject(job, 1)
        CloseHandle(job)
        throw new Error("AssignProcessToJobObject failed")
      }
      const jobId = `job_${job}`
      return {
        id: jobId,
        kill: () => {
          const r = TerminateJobObject(job, 1)
          CloseHandle(job)
          return r
        },
        exitCode: () => Promise.resolve(null),
      }
    },
  }
}
