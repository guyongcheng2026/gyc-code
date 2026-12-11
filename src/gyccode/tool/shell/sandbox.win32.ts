// Windows 上把子进程计入 Job Object：kill/终结时会把子进程树（含孙进程）
// 一并结束，避免孤儿进程继续读写工作区。启用条件：win32 + GYCCODE_EXPERIMENTAL_SANDBOX=1。
// koffi 调用模式对齐 src/core/util/dpapi.ts：func 签名里直接写结构体指针类型名，
// 调用时传入字段名匹配的普通对象，由 koffi 自动封送为指针。
//
// 降级契约：任何 koffi/Win32 调用失败都返回 null（例如本环境 koffi 无法将
// JS 值封送为 void * 结构体指针，SetInformationJobObject 返回 87），调用方
// 按无沙箱降级，绝不把沙箱故障变成 bash 工具崩溃。

import koffi from "koffi"
import { spawn as spawnChild } from "node:child_process"
import type { Sandbox } from "./sandbox"

const kernel32 = koffi.load("kernel32.dll")

const LimitInfo = koffi.struct("JobLimitInfo", {
  PerProcessUserTimeLimit: "int64_t",
  PerJobUserTimeLimit: "int64_t",
  LimitFlags: "uint32_t",
  MinimumWorkingSetSize: "uintptr_t",
  MaximumWorkingSetSize: "uintptr_t",
  ActiveProcessLimit: "uint32_t",
  Affinity: "uintptr_t",
  PriorityClass: "uint32_t",
  SchedulingClass: "uint32_t",
})

const CreateJobObjectW = kernel32.func(
  "void * __stdcall CreateJobObjectW(void *lpJobAttributes, const char16_t *lpName)",
)
const AssignProcessToJobObject = kernel32.func(
  "int32_t __stdcall AssignProcessToJobObject(void *hJob, uint32_t hProcess)",
)
const SetInformationJobObject = kernel32.func(
  "int32_t __stdcall SetInformationJobObject(void *hJob, int32_t JobObjectInfoClass, JobLimitInfo *lpJobObjectInfo, uint32_t cbJobObjectInfoLength)",
)
const TerminateJobObject = kernel32.func("int32_t __stdcall TerminateJobObject(void *hJob, uint32_t uExitCode)")
const CloseHandle = kernel32.func("int32_t __stdcall CloseHandle(void *hObject)")

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
const JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008
const JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x00000100
const JobObjectBasicLimitInformation = 2
const LIMIT_INFO_SIZE = LimitInfo.size

interface JobObjectSandboxOptions {
  readonly memoryLimitBytes?: number
  readonly activeProcessLimit?: number
}

function buildLimitInfo(
  limitFlags: number,
  memoryLimitBytes?: number,
  activeProcessLimit?: number,
): Record<string, unknown> {
  const info: Record<string, unknown> = { LimitFlags: limitFlags }
  if (memoryLimitBytes !== undefined) info.MaximumWorkingSetSize = BigInt(memoryLimitBytes)
  if (activeProcessLimit !== undefined) info.ActiveProcessLimit = activeProcessLimit
  return info
}

/**
 * 为已存在的进程 pid 建立 Job Object。terminate 时会结束 Job 里全部进程。
 * 失败返回 null，调用方按无沙箱降级。
 */
export const createJobForPid = (pid: number): { readonly terminate: () => boolean; readonly close: () => void } | null => {
  try {
    const job = CreateJobObjectW(null, null)
    if (!job) return null
    const ok = SetInformationJobObject(
      job,
      JobObjectBasicLimitInformation,
      buildLimitInfo(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE),
      LIMIT_INFO_SIZE,
    )
    if (ok !== 1) {
      CloseHandle(job)
      return null
    }
    const assigned = AssignProcessToJobObject(job, pid)
    if (assigned !== 1) {
      TerminateJobObject(job, 1)
      CloseHandle(job)
      return null
    }
    let closed = false
    return {
      terminate: () => {
        if (closed) return false
        closed = true
        const r = TerminateJobObject(job, 1)
        CloseHandle(job)
        return r === 1
      },
      close: () => {
        if (closed) return
        closed = true
        CloseHandle(job)
      },
    }
  } catch {
    return null
  }
}

export const jobObjectSandbox = (options: JobObjectSandboxOptions = {}): Sandbox => {
  const { memoryLimitBytes, activeProcessLimit } = options
  let limitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  if (activeProcessLimit !== undefined) limitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS
  if (memoryLimitBytes !== undefined) limitFlags |= JOB_OBJECT_LIMIT_PROCESS_MEMORY

  return {
    async spawn(input) {
      try {
        const job = CreateJobObjectW(null, null)
        if (!job) throw new Error("CreateJobObjectW failed")
        const ok = SetInformationJobObject(
          job,
          JobObjectBasicLimitInformation,
          buildLimitInfo(limitFlags, memoryLimitBytes, activeProcessLimit),
          LIMIT_INFO_SIZE,
        )
        if (ok !== 1) {
          CloseHandle(job)
          throw new Error("SetInformationJobObject failed")
        }
        const child = spawnChild(input.shell, [input.command], { cwd: input.cwd, env: input.env })
        const assigned = AssignProcessToJobObject(job, child.pid)
        if (assigned !== 1) {
          TerminateJobObject(job, 1)
          CloseHandle(job)
          child.kill()
          throw new Error("AssignProcessToJobObject failed")
        }
        const jobId = `job_${job}`
        let exited = false
        let exitCode: number | null = null
        child.on("exit", (code) => {
          exited = true
          exitCode = code ?? null
        })
        return {
          id: jobId,
          kill: () => {
            const r = TerminateJobObject(job, 1)
            CloseHandle(job)
            if (!exited) child.kill()
            return r === 1
          },
          exitCode: () => Promise.resolve(exited ? exitCode : null),
        }
      } catch {
        // 降级：不计入 Job Object，直接启动子进程；kill 只终结该子进程。
        const child = spawnChild(input.shell, [input.command], { cwd: input.cwd, env: input.env })
        let exited = false
        let exitCode: number | null = null
        child.on("exit", (code) => {
          exited = true
          exitCode = code ?? null
        })
        return {
          id: `plain_${child.pid}`,
          kill: () => {
            const r = child.kill()
            if (!exited) child.kill()
            return r
          },
          exitCode: () => Promise.resolve(exited ? exitCode : null),
        }
      }
    },
  }
}
