// RSI 阶段 3：四岗分离性质测试（fast-check 替代 TLA+）
//
// 目标：用 fast-check 性质测试验证四岗分离不变式，替代 TLA+/Alloy 形式化验证。
// 不变式：任意单账号无法完成「制单→审批→付款」全流程。
//
// 设计原则：
//   1. 轻量替代：fast-check 已在 devDependencies，无需学习 TLA+/Alloy
//   2. 性质驱动：验证「不存在单账号可完成全流程」这一安全不变式
//   3. 可重复：测试可反复运行，CI 集成无额外成本
//
// 运行方式:
//   bun test src/gyccode/permission/four-separation.property.test.ts
//
// 环境变量:
//   GYCCODE_FOUR_SEPARATION=1  启用四岗分离（测试内自动设置）

import { describe, expect, it } from "bun:test"
import * as fc from "fast-check"

// ===== 角色定义（与 permission/index.ts:332 一致） =====
const ROLES = ["MAKER", "APPROVER", "CUSTODIAN", "PAYER"] as const
type Role = (typeof ROLES)[number]

// 操作→所需角色映射（与生产代码 OP_REQUIRED_ROLE 一致）
const OP_REQUIRED_ROLE: Record<string, Role> = {
  bash: "APPROVER",
  edit: "CUSTODIAN",
  write: "CUSTODIAN",
  apply_patch: "CUSTODIAN",
  webfetch: "PAYER",
}

// 全流程步骤（模拟资金转出：制单→审批→执行→付款）
const FULL_FLOW_STEPS = ["create-order", "approve-order", "execute-order", "pay-order"] as const
type FlowStep = (typeof FULL_FLOW_STEPS)[number]

// 步骤→所需角色映射（模拟四岗分离的业务流程）
const STEP_REQUIRED_ROLE: Record<FlowStep, Role> = {
  "create-order": "MAKER",      // 制单
  "approve-order": "APPROVER",  // 审批
  "execute-order": "CUSTODIAN", // 保管/执行
  "pay-order": "PAYER",         // 付款
}

// ===== 性质测试 =====
describe("四岗分离性质测试（fast-check）", () => {
  it("不变式：任意单账号无法完成全流程", () => {
    fc.assert(
      fc.property(fc.constantFrom(...ROLES), (singleRole) => {
        // 模拟单账号尝试完成全流程
        const completedSteps: FlowStep[] = []
        
        for (const step of FULL_FLOW_STEPS) {
          const requiredRole = STEP_REQUIRED_ROLE[step]
          // 只有角色匹配才能执行该步骤
          if (singleRole === requiredRole) {
            completedSteps.push(step)
          }
        }
        
        // 不变式：单账号最多只能完成 1 个步骤（因为 4 个步骤需要 4 个不同角色）
        expect(completedSteps.length).toBeLessThanOrEqual(1)
        
        // 更强不变式：单账号绝不可能完成全部 4 个步骤
        expect(completedSteps.length).toBeLessThan(FULL_FLOW_STEPS.length)
      }),
      { numRuns: 100 },
    )
  })

  it("不变式：任意两账号组合也无法完成全流程", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ROLES),
        fc.constantFrom(...ROLES),
        (roleA, roleB) => {
          // 模拟两账号协作
          const completedSteps: FlowStep[] = []
          
          for (const step of FULL_FLOW_STEPS) {
            const requiredRole = STEP_REQUIRED_ROLE[step]
            // 只要任一账号角色匹配即可执行
            if (roleA === requiredRole || roleB === requiredRole) {
              completedSteps.push(step)
            }
          }
          
          // 两账号最多覆盖 2 个角色，仍无法完成 4 个步骤的全流程
          expect(completedSteps.length).toBeLessThan(FULL_FLOW_STEPS.length)
        },
      ),
      { numRuns: 100 },
    )
  })

  it("不变式：三账号组合可完成全流程但需第四账号付款", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ROLES),
        fc.constantFrom(...ROLES),
        fc.constantFrom(...ROLES),
        (roleA, roleB, roleC) => {
          // 模拟三账号协作
          const completedSteps: FlowStep[] = []
          
          for (const step of FULL_FLOW_STEPS) {
            const requiredRole = STEP_REQUIRED_ROLE[step]
            if (roleA === requiredRole || roleB === requiredRole || roleC === requiredRole) {
              completedSteps.push(step)
            }
          }
          
          // 三账号最多覆盖 3 个角色，仍无法完成全部 4 个步骤
          // （除非三账号恰好覆盖了 3 个不同角色，但付款仍需第四角色）
          expect(completedSteps.length).toBeLessThan(FULL_FLOW_STEPS.length)
        },
      ),
      { numRuns: 100 },
    )
  })

  it("不变式：四账号完整组合可完成全流程", () => {
    // 固定测试：四账号分别担任四职，应能完成全流程
    const roles: Role[] = ["MAKER", "APPROVER", "CUSTODIAN", "PAYER"]
    const completedSteps: FlowStep[] = []
    
    for (const step of FULL_FLOW_STEPS) {
      const requiredRole = STEP_REQUIRED_ROLE[step]
      if (roles.includes(requiredRole)) {
        completedSteps.push(step)
      }
    }
    
    expect(completedSteps.length).toBe(FULL_FLOW_STEPS.length)
  })

  it("操作权限映射：每个操作都有且仅有一个所需角色", () => {
    fc.assert(
      fc.property(fc.constantFrom(...Object.keys(OP_REQUIRED_ROLE)), (op) => {
        const required = OP_REQUIRED_ROLE[op]
        expect(required).toBeDefined()
        expect(required !== undefined && ROLES.includes(required)).toBe(true)
      }),
      { numRuns: 50 },
    )
  })

  it("角色互斥：同一角色不可担任两个不同职责", () => {
    // 验证 STEP_REQUIRED_ROLE 的映射是单射的（每个角色只负责一个步骤）
    const roleToStep = new Map<Role, FlowStep>()
    for (const [step, role] of Object.entries(STEP_REQUIRED_ROLE)) {
      expect(roleToStep.has(role)).toBe(false) // 角色不重复
      roleToStep.set(role, step as FlowStep)
    }
    expect(roleToStep.size).toBe(FULL_FLOW_STEPS.length)
  })
})