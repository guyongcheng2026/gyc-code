---
name: rsi
description: Use when performing recursive self-improvement on gyccode itself - optimizing prompts, refactoring non-core modules, running security audits, or executing the RSI pipeline (sandbox → snapshot → modify → verify → approve). Covers L0-L2 improvement layers with human-in-the-loop approval and formal boundary enforcement.
---

# RSI 递归自我改进

## 概述

RSI（Recursive Self-Improvement）是 gyccode 的受控自改进机制，允许在沙箱、人工审批、形式化边界约束下对提示词、非核心代码、架构组件进行递归优化。核心原则：**先围栏后自驾驶、人在环不可省略、可回滚**。

## 何时使用

- 优化提示词模板（L0 元数据层）
- 重构 scripts/ 下的工具脚本（L1 业务代码层）
- 验证权限/审计模块的安全不变式（L2 架构层）
- 运行安全审查与 RSI 闭环（任务完成后自动触发）

## 五阶段流程

### 阶段 0：基础设施与安全边界

**前置条件**：任何自改进前必须完成。

```bash
# 1. 执行沙箱（网络拦截 + 文件隔离）
bun scripts/sandbox-run.mjs --cwd <dir> -- <command>

# 2. 边界守卫（拦截 permission/audit/kms/credential 越权修改）
bun scripts/lint-boundary.mjs <file...>

# 3. 前置快照（复用 file-backup，5 秒回滚）
bun scripts/rsi-snapshot.mjs <file...>
```

**保护路径**（禁止自动修改）：
- `src/gyccode/permission/`
- `src/core/audit/`
- `src/core/kms/`
- `src/core/credential/`
- `src/core/permission/`

### 阶段 1：L0 元数据层受控自优化

**目标**：提示词/配置自优化，不触及核心业务逻辑。

```bash
# 分析历史数据，生成优化建议
bun scripts/prompt-optimize.mjs

# 运行 A/B 测试（10 个代表性任务 × 3 个变体）
GYCCODE_PROMPT_OPTIMIZE_DRY_RUN=0 bun scripts/prompt-optimize.mjs --ab-test

# 应用最优变体（需人工审批）
bun scripts/prompt-optimize.mjs --apply <variant-id>
```

**验收标准**：10 任务成功率 ≥ 基线，无新增安全警告，变更可审计。

### 阶段 2：L1 业务代码层受控自重构

**目标**：非核心模块自动重构，人工审批后合并。

```bash
# 分析候选重构目标
bun scripts/rsi-refactor.mjs

# 对指定目标执行重构（含快照 + 验证链）
GYCCODE_RSI_REFACTOR_DRY_RUN=0 bun scripts/rsi-refactor.mjs --run <target>

# 验证工作区改动
bun scripts/rsi-refactor.mjs --verify

# 覆盖率基线对比（退化 >5% 自动拒绝）
bun scripts/coverage-baseline.mjs --check
```

**验证链**：单测 + SAST + typecheck + bun audit 全过才进入审批。

### 阶段 3：L2 架构级自我演进

**目标**：权限/审计模块的验证辅助改进。

```bash
# fast-check 四岗分离性质测试（替代 TLA+）
bun test src/gyccode/permission/four-separation.property.test.ts

# 分支金丝雀 + 回滚演练
bun scripts/rsi-canary.mjs --create <name>
bun scripts/rsi-canary.mjs --drill
bun scripts/rsi-canary.mjs --merge  # 需人工确认
```

**不变式**：任意单账号无法完成「制单→审批→付款」全流程。

### 阶段 4：持续元优化与治理

**目标**：安全自进化治理体系。

```bash
# 漏洞闭环编排（vuln-watch → auto-patch → 审批 → 审计）
bun scripts/rsi-vuln-loop.mjs
bun scripts/rsi-vuln-loop.mjs --patch <vuln-id>
bun scripts/rsi-vuln-loop.mjs --audit

# 季度治理复盘
bun scripts/rsi-governance-review.mjs
```

**SLA**：P1≤24h / P2≤72h 修复时效。

## 安全约束

1. **不可越界修改**：禁止修改 permission/audit/kms/credential 目录
2. **必须可回滚**：每次修改前自动打快照，5 秒内可恢复
3. **必须有人工回环**：核心路径修改需人工审批（四岗分离）
4. **必须有形式化边界**：lint-boundary.mjs 拦截越权导入

## 常见错误

| 错误 | 修复 |
|------|------|
| 直接修改保护路径文件 | 先运行 lint-boundary.mjs 检查 |
| 快照失败后继续修改 | 快照失败只记警告，不阻断（与 file-backup 语义一致） |
| A/B 测试样本不足 | 10 任务 × 3 次取均值，避免小样本噪声 |
| 金丝雀分支未演练就合并 | 必须先运行 --drill 验证回滚机制 |

## 相关脚本

- `scripts/sandbox-run.mjs` - 执行沙箱
- `scripts/lint-boundary.mjs` - 边界守卫
- `scripts/rsi-snapshot.mjs` - 前置快照
- `scripts/prompt-optimize.mjs` - 提示词优化
- `scripts/rsi-refactor.mjs` - 自重构流水线
- `scripts/coverage-baseline.mjs` - 覆盖率基线
- `scripts/rsi-canary.mjs` - 分支金丝雀
- `scripts/rsi-vuln-loop.mjs` - 漏洞闭环
- `scripts/rsi-governance-review.mjs` - 季度治理复盘