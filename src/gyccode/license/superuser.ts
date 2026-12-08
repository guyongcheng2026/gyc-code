// 超级用户 License：以「手册号（注册号）」白名单方式授权，与 Ed25519 签名
// License 并行存在。适用于内部/自用场景——管理员预置 superuser.json 注册信息，
// 用户执行 `gyc license activate <手册号>` 完成激活；此后 check() 直接放行全部权限。
//
// 与 license.dat 的区别：license.dat 是密码学签名 + 设备绑定，私钥离线保管；
// superuser.json 是明文注册表（0o600 权限），授权凭据即手册号本身。
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { isRecord } from "@/util/record"

const LICENSE_DIR = join(homedir(), ".gyc", "license")
const SUPERUSER_FILE = join(LICENSE_DIR, "superuser.json")
const ACTIVATED_FILE = join(LICENSE_DIR, "activated.json")

/** 全部功能权限位（BASE | MODEL_SNAPSHOT | CROSS_TERMINAL | WORKFLOW_AUTO_COMMIT）。 */
export const ALL_FEATURES = 0b1111

export interface SuperuserEntry {
  readonly name: string
  readonly phone: string
  readonly mac: string
  readonly manualNo: string
  readonly features: number
  readonly expiresAt: number // Unix 毫秒，0 表示永久
}

export interface SuperuserRegistry {
  readonly users: readonly SuperuserEntry[]
}

function ensureDir(): void {
  mkdirSync(LICENSE_DIR, { recursive: true })
}

function normalizeEntry(value: unknown): SuperuserEntry | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.manualNo !== "string" || typeof value.features !== "number") return undefined
  return {
    name: typeof value.name === "string" ? value.name : "",
    phone: typeof value.phone === "string" ? value.phone : "",
    mac: typeof value.mac === "string" ? value.mac : "",
    manualNo: value.manualNo,
    features: value.features,
    expiresAt: typeof value.expiresAt === "number" ? value.expiresAt : 0,
  }
}

/** 读取超级用户注册表，不存在或格式非法返回 undefined。 */
export function readSuperuserRegistry(): SuperuserRegistry | undefined {
  if (!existsSync(SUPERUSER_FILE)) return undefined
  try {
    const raw = JSON.parse(readFileSync(SUPERUSER_FILE, "utf8")) as unknown
    if (!isRecord(raw) || !Array.isArray(raw.users)) return undefined
    const users = raw.users.map(normalizeEntry).filter((u): u is SuperuserEntry => u !== undefined)
    return users.length > 0 ? { users } : undefined
  } catch {
    return undefined
  }
}

/** 写入超级用户注册表（管理员预置，文件权限 0o600）。 */
export function writeSuperuserRegistry(registry: SuperuserRegistry): void {
  ensureDir()
  writeFileSync(SUPERUSER_FILE, JSON.stringify(registry, null, 2), { mode: 0o600 })
  chmodSync(SUPERUSER_FILE, 0o600)
}

/** 读取已激活的手册号，不存在返回 undefined。 */
export function readActivatedManualNo(): string | undefined {
  if (!existsSync(ACTIVATED_FILE)) return undefined
  try {
    const raw = JSON.parse(readFileSync(ACTIVATED_FILE, "utf8")) as unknown
    return isRecord(raw) && typeof raw.manualNo === "string" ? raw.manualNo : undefined
  } catch {
    return undefined
  }
}

/** 激活：校验手册号是否在注册表中，通过则写入激活标记。 */
export function activate(manualNo: string): { ok: boolean; message: string } {
  const trimmed = manualNo.trim()
  if (!trimmed) return { ok: false, message: "手册号不能为空" }
  const registry = readSuperuserRegistry()
  if (!registry) return { ok: false, message: "未找到超级用户注册信息（superuser.json）" }
  const entry = registry.users.find((u) => u.manualNo === trimmed)
  if (!entry) return { ok: false, message: `手册号 ${trimmed} 未注册` }
  if (entry.expiresAt !== 0 && Date.now() > entry.expiresAt) return { ok: false, message: "该手册号已过期" }
  ensureDir()
  writeFileSync(
    ACTIVATED_FILE,
    JSON.stringify({ manualNo: trimmed, activatedAt: Date.now() }, null, 2),
    { mode: 0o600 },
  )
  chmodSync(ACTIVATED_FILE, 0o600)
  return { ok: true, message: `激活成功：${entry.name}（${entry.manualNo}），已获得全部权限` }
}

/** 当前激活的超级用户（激活标记 + 注册表匹配 + 未过期），无则 undefined。 */
export function activatedSuperuser(): SuperuserEntry | undefined {
  const manualNo = readActivatedManualNo()
  if (!manualNo) return undefined
  const registry = readSuperuserRegistry()
  if (!registry) return undefined
  const entry = registry.users.find((u) => u.manualNo === manualNo)
  if (!entry) return undefined
  if (entry.expiresAt !== 0 && Date.now() > entry.expiresAt) return undefined
  return entry
}
