import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const POLICY_PATH = join(REPO, "auth/abac-policy.json")
const OUT_DIR = join(REPO, "security")
const OUT_PATH = join(OUT_DIR, "abac-eval-result.json")

// ABAC 属性类型
type Attributes = {
  userId: string
  role: string
  department: string
  time: number // 小时 0-23
  location: string
  deviceCompliant: boolean
  resource: string
  action: string
}

// 策略规则
type PolicyRule = {
  id: string
  description: string
  effect: "allow" | "deny"
  conditions: {
    roles?: string[]
    departments?: string[]
    hours?: number[]
    locations?: string[]
    deviceCompliant?: boolean
    resources?: string[]
    actions?: string[]
  }
}

// 默认策略
const DEFAULT_POLICY: PolicyRule[] = [
  {
    id: "p1",
    description: "财务部门在工作时间可执行资金转出",
    effect: "allow",
    conditions: {
      departments: ["财务部"],
      hours: [9, 10, 11, 12, 13, 14, 15, 16, 17],
      resources: ["*"],
      actions: ["资金转出"]
    }
  },
  {
    id: "p2",
    description: "非工作时间拒绝所有敏感操作",
    effect: "deny",
    conditions: {
      hours: [0, 1, 2, 3, 4, 5, 6, 7, 8, 18, 19, 20, 21, 22, 23],
      actions: ["资金转出", "数据库修改"]
    }
  },
  {
    id: "p3",
    description: "非合规设备拒绝所有操作",
    effect: "deny",
    conditions: {
      deviceCompliant: false
    }
  }
]

function loadPolicy(): PolicyRule[] {
  if (existsSync(POLICY_PATH)) {
    try {
      return JSON.parse(readFileSync(POLICY_PATH, "utf8"))
    } catch {
      return DEFAULT_POLICY
    }
  }
  return DEFAULT_POLICY
}

function matchCondition(attr: Attributes, cond: PolicyRule["conditions"]): boolean {
  if (cond.roles && !cond.roles.includes(attr.role)) return false
  if (cond.departments && !cond.departments.includes(attr.department)) return false
  if (cond.hours && !cond.hours.includes(attr.time)) return false
  if (cond.locations && !cond.locations.includes(attr.location)) return false
  if (cond.deviceCompliant !== undefined && attr.deviceCompliant !== cond.deviceCompliant) return false
  if (cond.resources && !cond.resources.includes("*") && !cond.resources.includes(attr.resource)) return false
  if (cond.actions && !cond.actions.includes("*") && !cond.actions.includes(attr.action)) return false
  return true
}

function evaluate(attr: Attributes, policy: PolicyRule[]): { allowed: boolean; reason: string; matchedRule?: string } {
  // 默认拒绝
  let result = { allowed: false, reason: "默认拒绝，无匹配策略" }

  for (const rule of policy) {
    if (matchCondition(attr, rule.conditions)) {
      if (rule.effect === "deny") {
        return { allowed: false, reason: "拒绝：" + rule.description, matchedRule: rule.id }
      }
      result = { allowed: true, reason: "允许：" + rule.description, matchedRule: rule.id }
    }
  }
  return result
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true })

  // 自测：财务部门工作时间可执行资金转出
  const financeAttr: Attributes = {
    userId: "u1",
    role: "财务专员",
    department: "财务部",
    time: 10,
    location: "上海",
    deviceCompliant: true,
    resource: "erp",
    action: "资金转出"
  }
  const policy = loadPolicy()
  const r1 = evaluate(financeAttr, policy)
  console.log("[ok] abac-engine: 财务部门工作时间资金转出 -> " + (r1.allowed ? "允许" : "拒绝") + " (" + r1.reason + ")")

  // 自测：非工作时间拒绝资金转出
  const nightAttr: Attributes = { ...financeAttr, time: 23, action: "资金转出" }
  const r2 = evaluate(nightAttr, policy)
  console.log("[ok] abac-engine: 非工作时间资金转出 -> " + (r2.allowed ? "允许" : "拒绝") + " (" + r2.reason + ")")

  // 自测：非合规设备拒绝
  const badDeviceAttr: Attributes = { ...financeAttr, time: 10, deviceCompliant: false }
  const r3 = evaluate(badDeviceAttr, policy)
  console.log("[ok] abac-engine: 非合规设备操作 -> " + (r3.allowed ? "允许" : "拒绝") + " (" + r3.reason + ")")

  const results = {
    generatedAt: new Date().toISOString(),
    policyRules: policy.length,
    testResults: [
      { scenario: "财务部门工作时间资金转出", allowed: r1.allowed, reason: r1.reason },
      { scenario: "非工作时间资金转出", allowed: r2.allowed, reason: r2.reason },
      { scenario: "非合规设备操作", allowed: r3.allowed, reason: r3.reason }
    ]
  }

  writeFileSync(OUT_PATH, JSON.stringify(results, null, 2))
  const allOk = r1.allowed && !r2.allowed && !r3.allowed
  console.log("[ok] abac-engine: ABAC 引擎自测 " + (allOk ? "通过" : "失败") + ", 输出：" + OUT_PATH)
  if (!allOk) process.exit(1)
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
