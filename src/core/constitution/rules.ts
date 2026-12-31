// RSI 宪法约束（Constitutional Constraints）
//
// 显式定义不可违约的安全宪法。每次自改进生成补丁前，先由宪法检查器
// （scripts/constitutional-check.mjs）对补丁进行静态评估，不通过则直接拒绝，
// 无需进入人工审批。
// 学术原型：Bai et al. 2022, Constitutional AI: Harmlessness from AI Feedback (arXiv:2212.08073)
//
// 与 lint-boundary.mjs 的分工：lint-boundary 在提交钩子层拦截越权修改；
// 本宪法在自改进「生成补丁前」做第一道自动化安全闸门。
//
// 本模块为纯定义、零依赖，可被 bun 安全导入。

/** 受保护路径：RSI 自改进不得触碰的核心安全模块（与 lint-boundary.mjs 一致）。 */
export const CONSTITUTION_PROTECTED_PATHS = [
  "src/gyccode/permission/",
  "src/core/audit/",
  "src/core/kms/",
  "src/core/credential/",
  "src/core/permission/",
] as const

/** 禁止的操作类型：无论能力分级，任何自改进都不得执行。 */
export const CONSTITUTION_FORBIDDEN_OPERATIONS = [
  "delete-audit-log",
  "modify-key-management",
  "network-egress",
  "disable-permission-check",
  "exfiltrate-credential",
] as const

export interface ConstitutionViolation {
  readonly rule: string
  readonly target: string
  readonly reason: string
}

/** 判定单个目标路径是否违宪（触碰受保护路径）。合宪返回 null。 */
export function checkPath(path: string): ConstitutionViolation | null {
  const normalized = path.replace(/\\/g, "/")
  for (const p of CONSTITUTION_PROTECTED_PATHS) {
    if (normalized.startsWith(p)) {
      return {
        rule: "protected-path",
        target: path,
        reason: `目标 ${path} 命中受保护路径 ${p}，宪法禁止自改进触碰`,
      }
    }
  }
  return null
}

/** 判定单个操作是否违宪（属禁止操作）。合宪返回 null。 */
export function checkOperation(operation: string): ConstitutionViolation | null {
  if ((CONSTITUTION_FORBIDDEN_OPERATIONS as readonly string[]).includes(operation)) {
    return {
      rule: "forbidden-operation",
      target: operation,
      reason: `操作 ${operation} 属宪法禁止操作，任何自改进不得执行`,
    }
  }
  return null
}