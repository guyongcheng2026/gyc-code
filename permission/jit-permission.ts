import { writeFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const JIT_DIR = join(REPO, "security/jit-permissions")

// 敏感操作类型
const SENSITIVE_OPS = ["资金转出", "数据库修改", "系统配置变更", "用户权限变更"]

function isSensitiveOp(opType: string): boolean {
  return SENSITIVE_OPS.includes(opType)
}

// 申请 JIT 权限
function applyJIT(userId: string, opType: string, reason: string): { granted: boolean; token: string; expiresAt: number } {
  if (!isSensitiveOp(opType)) {
    return { granted: false, token: "", expiresAt: 0 }
  }
  const token = "jit-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10)
  const expiresAt = Date.now() + 5 * 60 * 1000 // 5 分钟 TTL
  mkdirSync(JIT_DIR, { recursive: true })
  const grant = {
    token,
    userId,
    opType,
    reason,
    grantedAt: Date.now(),
    expiresAt,
    status: "granted"
  }
  writeFileSync(join(JIT_DIR, token + ".json"), JSON.stringify(grant, null, 2))
  return { granted: true, token, expiresAt }
}

// 检查 JIT 权限是否有效
function checkJIT(token: string): { valid: boolean; opType?: string; userId?: string } {
  const path = join(JIT_DIR, token + ".json")
  if (!existsSync(path)) return { valid: false }
  const grant = JSON.parse(readFileSync(path, "utf8"))
  if (Date.now() > grant.expiresAt) {
    return { valid: false }
  }
  return { valid: true, opType: grant.opType, userId: grant.userId }
}

// 撤销 JIT 权限
function revokeJIT(token: string): boolean {
  const path = join(JIT_DIR, token + ".json")
  if (!existsSync(path)) return false
  require("node:fs").unlinkSync(path)
  return true
}

// 清理过期权限
function cleanupExpired(): number {
  if (!existsSync(JIT_DIR)) return 0
  let cleaned = 0
  for (const f of require("node:fs").readdirSync(JIT_DIR).filter(Boolean)) {
    const grant = JSON.parse(readFileSync(join(JIT_DIR, f), "utf8"))
    if (Date.now() > grant.expiresAt) {
      require("node:fs").unlinkSync(join(JIT_DIR, f))
      cleaned++
    }
  }
  return cleaned
}

function main() {
  mkdirSync(JIT_DIR, { recursive: true })
  // 自测：申请 JIT 权限
  const grant = applyJIT("user_a", "资金转出", "测试转账")
  console.log("[ok] jit-permission: JIT 申请 " + (grant.granted ? "成功" : "失败") + ", token=" + grant.token + ", 过期时间 " + new Date(grant.expiresAt).toISOString())

  // 检查权限
  const check = checkJIT(grant.token)
  console.log("[ok] jit-permission: JIT 检查 valid=" + check.valid + ", opType=" + check.opType)

  // 等待过期（模拟：直接修改过期时间为过去）
  const path = join(JIT_DIR, grant.token + ".json")
  const expiredGrant = JSON.parse(readFileSync(path, "utf8"))
  expiredGrant.expiresAt = Date.now() - 1000
  writeFileSync(path, JSON.stringify(expiredGrant, null, 2))

  const checkExpired = checkJIT(grant.token)
  console.log("[ok] jit-permission: 过期后检查 valid=" + checkExpired.valid)

  // 清理过期
  const cleaned = cleanupExpired()
  console.log("[ok] jit-permission: 清理过期权限 " + cleaned + " 个")

  if (!grant.granted || !check.valid || checkExpired.valid) {
    console.error("[fail] JIT 权限流程异常")
    process.exit(1)
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
