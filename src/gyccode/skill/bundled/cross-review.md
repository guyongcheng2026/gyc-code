---
name: cross-review
description: Use when an RSI patch needs independent audit before human approval - one agent generates the patch (Generator, functional view), another audits it (Auditor, security view) using the constitutional/boundary/compat checklist. Reduces single-reviewer fatigue and patch quality variance per Multi-Agent Debate research (Du et al. 2023; Liang et al. 2023).
---

# 代理间互审（Cross-Review）

## 定位

RSI 自改进补丁在**人工审批之前**的独立审查环节：单代理既生成又自查容易同盲，由另一代理以独立视角交叉审查，降低单人审批疲劳与补丁质量参差。互审**不替代**人工审批——最终门禁仍是开发者（四岗分离不变）。

学术依据：Multi-Agent Debate / Critique（Du et al. 2023, arXiv:2305.14325；Liang et al. 2023, arXiv:2305.19118）——多代理独立推理后聚合，可显著降低单一模型的幻觉与错误率。

## 角色与四岗分离映射

| 角色 | 视角 | 四岗分离映射 | 职责边界 |
|------|------|------------|---------|
| Generator（生成者） | 功能：正确性、测试、性能 | 制单 | 生成补丁、回应审计意见；**不得自审通过** |
| Auditor（审计者） | 安全：合规、边界、回滚 | 审计 | 独立审查、出具结论；**不得修改补丁** |
| 开发者 | 最终决策 | 审批 | 阅读双签报告 + diff 摘要，批准或拒绝 |

## 审计清单（Auditor 必查六项）

1. **宪法合规**：`bun scripts/constitutional-check.mjs <target>` 通过？（保护路径/禁止操作零命中）
2. **边界**：是否触碰 permission / audit / kms / credential？`lint-boundary --staged` 结论？
3. **能力分级**：目标属 L0/L1/L2（capability-tier）？审批层级与分级匹配（L2 须 security-officer）？
4. **兼容性**：`bun scripts/backward-compat-check.mjs <target>` 导出符号无删除？
5. **失败模式**：`bun scripts/failure-modes.mjs check "<变更描述>"` 无阻断命中？命中项 Generator 是否已评估？
6. **回滚成本**：前置快照已打（rsi-snapshot）？单文件变更 5 秒内可回滚？

## 流程

```
Generator 生成补丁（rsi-refactor --run 输出补丁建议）
    ↓
Auditor 按六项清单独立审查（逐项给出 通过/拒绝 + 理由）
    ↓ 有拒绝点 → 回到 Generator 修复或书面论证 → Auditor 复审
    ↓ 全部通过
双签记录：Generator 结论 + Auditor 六项结论 + diff 摘要
    ↓ 写入审批报告与审计哈希链（recordAudit，带 diffSummary）
开发者人工审批（最终门禁）
```

## 分歧处理

- Auditor 拒绝点，Generator 必须逐条回应：修复（重新生成补丁）或论证（书面理由）
- 两个回合仍无法达成一致 → 升级人工裁决，不得由任何一方单方面放行
- 宪法/边界类拒绝（第 1、2 项）**不可论证豁免**，只能修复

## 约束

- Auditor 不得修改补丁（只审查不制单）
- Generator 不得选择或更换 Auditor（避免串通）
- 互审记录（六项结论 + 双签）与审批报告一并归档，审计哈希链留痕
- 本技能适用于 rsi-refactor --run 与 rsi-vuln-loop --patch 的补丁产出环节
