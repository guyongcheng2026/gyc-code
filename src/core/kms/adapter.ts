// KMS 密钥注入适配器（7.4-P1）
//
// 敏感信息必须经环境变量或密钥管理注入，禁止硬编码在 CLI 配置文件或安装包中。
// 支持两种来源：
//   1. 环境变量：GYCCODE_KMS_<NAME>（优先）
//   2. 本地 KMS 模拟：src/core/kms/local-store.json（开发/测试用）
//
// 禁止直接在代码中写入明文密钥。

import { readFileSync, existsSync } from "fs"
import { join } from "path"
import { Path } from "../global"

// 本地 KMS 模拟存储只能位于用户 state 目录或显式环境变量指定路径，
// 绝不能按 process.cwd() 读取（恶意仓库可提交 local-store.json 注入密钥）。
const LOCAL_STORE = process.env.GYCCODE_KMS_LOCAL_STORE || join(Path.state, "kms", "local-store.json")

export interface KeyMaterial {
  name: string
  value: string
  source: "env" | "local-store"
}

/** 从环境变量或本地 KMS 获取密钥。未找到时抛错，禁止回退到明文。 */
export function getSecret(name: string): KeyMaterial {
  // 1. 环境变量（优先）
  const envName = `GYCCODE_KMS_${name.toUpperCase()}`
  const envVal = process.env[envName]
  if (envVal) {
    return { name, value: envVal, source: "env" }
  }

  // 2. 本地 KMS 模拟（仅开发/测试）
  if (existsSync(LOCAL_STORE)) {
    try {
      const store = JSON.parse(readFileSync(LOCAL_STORE, "utf8")) as Record<string, { value?: unknown } | undefined>
      const entry = store[name]
      if (entry && typeof entry.value === "string") {
        return { name, value: entry.value, source: "local-store" }
      }
    } catch {
      // 忽略解析错误，继续抛错
    }
  }

  throw new Error(
    `密钥未通过 KMS 注入：${name}。请设置环境变量 ${envName} 或配置本地 KMS 存储，禁止在代码中硬编码明文密钥。`,
  )
}

/** 判断给定字符串是否为明文密钥（禁止入库）。 */
export function isPlaintextSecret(value: string): boolean {
  // 密钥长度阈值：16 字节以上且包含高熵字符
  return value.length >= 16 && /[A-Za-z0-9+\/=]{16,}/.test(value)
}

/** 断言给定值不是明文密钥，防止意外入库。 */
export function assertNoPlaintextSecret(name: string, value: string): void {
  if (isPlaintextSecret(value)) {
    throw new Error(
      `检测到疑似明文密钥：${name}。请通过 GYCCODE_KMS_${name.toUpperCase()} 环境变量或 KMS 注入，禁止明文写入代码或配置文件。`,
    )
  }
}
