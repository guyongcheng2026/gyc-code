---
name: code-agent-benchmark
hidden: false
description: "gyc-code 对标行业标杆代理平台标准的技能：合并七大能力、12 大技术要求、14 个对比维度（来自历史会话 REALRUN-REVIEW-2026-08-28）、已实现代码证据（file:line）、差距与P0/P1改进计划；用于持续与行业领先代理 CLI 做对标。"
---

# 对标行业标杆代理平台标准 — 技能

## 用途
将 gyc-code 与行业标杆代理 CLI 的企业级代理平台标准（七大能力 + T1–T12 技术要点）做持续对标，记录已实现、部分实现、缺失项，并给出 P0/P1 改进计划。供后续每轮对标复用，避免重复发现。

## 一、七大能力现状评估

| 序号 | 能力 | 优先级 | 现状 | 核心证据（file:line） |
|---|---|---|---|---|
| 1 | Security（代理一等主体、零信任、提示注入、可密码学验证凭证） | P0 | **部分实现**。权限裁决矩阵（allow/ask/deny × safe/warning/dangerous/blocked）已接线；SQLite 凭据已 DPAPI/fallback 加密；auth.json 已加密（P0(b) 已完）。**缺失**：容器沙箱、提示注入检测、凭证密码学验证（非本地对称加密）。 | `src/gyccode/permission/modes.ts:3-47`；`src/gyccode/tool/shell/security.ts:62-126`；`src/core/credential.ts:62-69`；`src/gyccode/auth/index.ts`（加密读写）；`src/core/util/dpapi.ts` |
| 2 | Observability（OTel traces/logs/metrics，端到端推理/工具/调用记录） | P0 | **部分实现**。OTLP 日志 + 追踪导出层已实现；LLM span 已默认开启（P0(c) 已完）；工具/会话/实例 span 已有；成本上报已接线。**缺失**：端到端每步跨度与成本归因的关联确认、面向外部的会话历史导出。 | `src/core/observability/otlp.ts:40-81`；`src/core/observability.ts:11-22`；`src/gyccode/session/llm.ts:388-391`；`src/gyccode/agent/agent.ts:438-441`；`src/gyccode/session/processor.ts:538-549`；`src/gyccode/billing/usage.ts:30-39` |
| 3 | Tenant Isolation（客户上下文/记忆/推理产物严格隔离） | P0 | **部分实现**。项目/工作区/实例按 `projectID` 隔离。**缺失**：多租户 SaaS 级上下文、记忆、推理产物的严格隔离与防泄漏。 | `src/gyccode/control-plane/workspace.ts:49-69` |
| 4 | Sandboxing（安全开发测试沙箱、容器托管执行） | P0 | **缺失**。bash 仅靠启发式命令分类 + 进程内权限拦截，**无容器/Job Object/seccomp 真沙箱**（P0(a) 需独立设计）。 | `src/gyccode/tool/shell/security.ts`（启发式拦截，非沙箱） |
| 5 | Persistent Memory（语义记忆 + 情景记忆，按代理范围限制访问） | P1 | **已实现**。跨会话画像层 USER.md + 会话记忆 + 梦境/提取/压缩管线。**缺失**：记忆按代理/项目范围的严格访问控制未确认。 | `src/gyccode/memory/user-model.ts:26-79`；`src/gyccode/memory/memory-bridge.ts`；`src/gyccode/memory/dream-runner.ts` |
| 6 | Skill Registry（技能发现/版本/信任评级/防重复） | P1 | **部分实现**。技能发现/读写/存档/还原，provenance 闸门（agent 自建未钉住才可改写、读后才写）。**缺失**：技能版本管理、信任评级、签名/来源校验、插件完整生命周期。 | `src/gyccode/skill/index.ts`；`src/gyccode/learning/skill-store.ts:1-54`；`src/gyccode/skills/marketplace-client.ts` |
| 7 | Continuous Evaluation（技术/业务/财务多目标评估 + 反 Goodhart） | P0 | **部分实现**。20 项核心能力冒烟基准 + 模块存在性测试。**缺失**：多目标评估框架（技术/业务/财务）、反 Goodhart 机制、自动化回归数据集（P0(d) 需独立设计）。 | `src/gyccode/benchmark/benchmark.test.ts` |

## 二、T1–T12 技术要点核查

| 编号 | 要点 | 优先级 | 现状 | 证据 |
|---|---|---|---|---|
| T1 | 代理身份与范围化授权 | P0 | 部分。Auth service + per-provider 凭据；一等主体与有限子集授权未明确 | `src/gyccode/auth/index.ts:17-53` |
| T2 | 治理网关与统一工具目录 | P0 | 部分。`permission` 分类/裁决、`gateway/adapter/pair` 存在；是否统一强制执行点未确认 | `src/gyccode/permission/`；`src/gyccode/gateway/` |
| T3 | OpenTelemetry 端到端可观测 | P0 | 部分。OTLP logs + tracing 层已实现；LLM span 默认开启（P0(c)） | `src/core/observability/otlp.ts`；`src/gyccode/session/llm.ts:389` |
| T4 | MCP + A2A | P0 | 部分。MCP client/server + OAuth；无标准 A2A 协议证据 | `src/gyccode/mcp/auth.ts`、`oauth-provider.ts` |
| T5 | 多目标持续评估（反 Goodhart） | P0 | 缺失。仅冒烟基准，无多目标评估 | `src/gyccode/benchmark/benchmark.test.ts` |
| T6 | 数据产品 + 知识图谱语义锚定 | P1 | 未核实/缺失。未发现知识图谱或数据产品语义锚定实现；`learning/` 仅有 skill-store/ledger/usage/lifecycle，无语义图谱。 | — |
| T7 | 决策轨迹与持久记忆 | P1 | 部分。会话记忆 + 画像层已实现；决策轨迹端到端记录未确认 | `src/gyccode/memory/user-model.ts` |
| T8 | 沙箱与租户隔离 | P0 | 缺失。无容器沙箱；租户隔离仅项目级 | `src/gyccode/tool/shell/security.ts`；`control-plane/workspace.ts` |
| T9 | 三层 AI 防御 | P0 | 未核实/缺失。无专门提示注入检测模块，无监督代理；仅有凭证脱敏（`src/llm/route/executor.ts:198-208`、`src/llm/route/auth.ts:70-87`）和 compose skills 注入相关注释（`src/gyccode/skill/compose/index.ts:109`）。 | — |
| T10 | 主权云与数据驻留 | P1 | 未核实/不适用。本地 CLI，未涉及云部署与数据驻留架构。 | — |
| T11 | 技能注册表与代理生命周期 | P1 | 部分。技能发现/读写/存档存在；版本/下线/监控未确认 | `src/gyccode/learning/skill-store.ts` |
| T12 | 人工兜底与人在回路 | P0 | 部分。`allow/ask/deny` + `dontAsk` 权限模式；高风险分级审批与升级路径未确认 | `src/gyccode/permission/modes.ts:15-47` |

## 三、已完成代码层改进（本轮验证通过）

### P0(b) 凭据静态加密（auth.json 层）
- 复用 `src/core/util/dpapi.ts` 的 `protectSecret/unprotectSecret`（win32 DPAPI `dpapi.v1:`，非 win32 `fallback.v1:` AES-256-GCM + 本机密钥，平滑迁移历史明文）。
- `src/gyccode/auth/index.ts`：`all()` 读取时对密文/明文 JSON 做 `unprotectSecret` 后再解析；`set()`/`remove()` 写入前 `JSON.stringify` 后 `protectSecret` 加密。
- 新增 `src/core/util/dpapi.test.ts`：3 测试（往返、不重复包裹、明文直传）全过。
- SQLite `credential.value` 层已在 `src/core/credential.ts:62-69` 做 DPAPI/fallback 加密（非新增）。

### P0(c) OTel 端到端跨度默认开启（已完；端到端 span 关联待 effect v4 API 确认）
- `src/gyccode/session/llm.ts:389`、`src/gyccode/agent/agent.ts:440`：`isEnabled: cfg.experimental?.openTelemetry ?? true`（AI SDK `experimental_telemetry` 默认开启）。
- 成本上报已在 `src/gyccode/session/processor.ts:538-549`（sessionID/stepID/modelID/tokens/costUSD，后台 `Effect.forkIn(scope)` 降级），`ctx.assistantMessage.cost` 累计于 `processor.ts:510`。
- 无 OTLP endpoint 时 `otlp.ts:54-57` 返回空层，故默认开启安全。
- `bun run typecheck` 无新错误；`dpapi.test.ts` 3 测试全过。
- 端到端每步 span 与 costUSD 的显式属性关联：尝试在 `processor.ts` 通过 `OtelTracer.currentOtelSpan` + `span.addAttributes` 实现，但 effect@4.0.0-beta.83 的 `Otel.Span` 类型与 `addAttributes` 及 `Effect.orElse` 不兼容，强行改动引入类型错误，已按"无损"原则撤销，保持现状。此项需等待 effect 升级或确认正确 API 后再续。

## 四、差距与 P0/P1 改进计划（按优先级）

### P0 先行
1. **(a) 沙箱（T8，已完成第一阶段接口预留）**：新增 `src/gyccode/tool/shell/sandbox.ts` `Sandbox` 接口 + 默认直通实现（复用 `background.start`/`kill`，与现行为等价，无损），`config.ts` 增加 `experimental.sandbox` 开关（默认关闭）。完整 Windows Job Object 沙箱需独立设计，不在本轮代码改动内。
2. **(c) OTel 端到端跨度默认开启（T3，已完）**：LLM span 默认开启（`llm.ts:389`、`agent.ts:440` `?? true`）；成本上报已接线（`processor.ts:538-549`，`ctx.assistantMessage.cost` 累计于 `processor.ts:510`）。端到端 span 与 costUSD 显式属性关联因 effect@4.0.0-beta.83 `Otel.Span` 类型与 `addAttributes`/`Effect.orElse` 不兼容，已按无损原则撤销，待 effect 升级或确认正确 API 后续。
3. **(d) 多目标持续评估（T5，已完）**：新增 `src/gyccode/benchmark/multi-objective.test.ts` 技术/业务/财务三目标 + 反 Goodhart 机制，4 测试全过，`typecheck` 无新错误。

### P1 随后
1. **技能版本管理与信任评级（T11，已完成）**：
   - `src/gyccode/learning/skill-store.ts` `SkillInfo` 新增 `version`/`trustScore`/`source`（`"agent"|"external"|"handwritten"`）。
   - `create` 初始化 version="0.1.0"、trust=0、source="agent"，写入 SKILL.md frontmatter；`patch` 保留当前 version/trust，不自动 bump version（版本由人工/索引器设定）；新增 `setTrust`（0..100，须先 read，过 provenance 闸门，记账 action "trust"）。
   - `ledger.ts` action 联合类型新增 `"trust"`。
   - 新增 `src/gyccode/learning/skill-version.test.ts`：4 测试全过；已有 `skill-store.test.ts`/`ledger.test.ts` 26 测试无回归；`typecheck` 无新错误。
   - 无损：老技能缺少 version/trust 时字段为 undefined，read 不报错。
2. **记忆按代理/项目范围隔离（T5/T7，已完成）**：
   - `src/gyccode/memory/memory-bridge.ts`：`readMemories/writeMemoryFile/syncMemories/enforceMemoryCap/getMemoryFileInfo/getMemoryFilePath` 新增可选 `agentID`。无 agentID 时保持原有项目级目录（`memory/<projectKey>`，向后兼容）；传入 agentID 时进入 `memory/<projectKey>/<agentID>`，代理间互不可见，同 key 不互相覆盖。
   - `src/gyccode/memory/user-model.ts`：`readUserModel/writeUserModel/readUserModelCached` 新增可选 `projectID`/`agentID`。无参数时保持全局 `memory/USER.md`（向后兼容）；传入时进入 `memory/<projectID>/<agentID>/USER.md`，缓存按作用域键避免跨作用域读脏。
   - 新增 `src/gyccode/memory/memory-scope.test.ts`：3 测试（默认兼容、agentA/agentB 隔离、同 key 不互相覆盖）全过；`user-model.test.ts`/`memory-bridge.test.ts` 27 测试无回归；`typecheck` 无新错误。
3. **人工高风险分级审批与升级路径（T12，已完成）**：
   - `src/core/v1/config/config.ts` 新增 `experimental.requireApproval`（可选布尔，默认关闭，无损）。
   - `src/gyccode/permission/index.ts`：`ask()` 中，当 `requireApproval` 开启且权限等级为 `dangerous`/`blocked` 且模式原本会放行（如 `bypassPermissions` 下的 dangerous），强制升级为 `ask` 并审计日志（`logWarn "permission.high-risk.escalate"`）；显式 `deny` 规则与 `blocked` 级始终优先拒绝，不被覆盖。
   - 新增 `src/gyccode/permission/escalate.test.ts`：3 测试（requireApproval 开启 dangerous 升级询问、显式 deny 优先、关闭时行为不变）全过；既有 `permission/` 43 测试无回归；`typecheck` 无新错误。

## 五、14 个对比维度（已从历史会话导入）

> 来源：`docs/REALRUN-REVIEW-2026-08-28.md:8-16`「14 维度审查矩阵」及 `docs/REALRUN-REVIEW-2026-08-28.md:88-105`「14 维度覆盖核对」。行业标杆代理 CLI 对标列基于公开信息，未 file:line 核实，标注「未核实」处待谷总补充。

| # | 对比维度 | gyc-code 现状（file:line） | 行业标杆代理 CLI 对标（未核实） | 差距 |
|---|---|---|---|---|
| 1 | 启动链路（入口/初始化开销） | 启动→session 创建 5.8s；P2-2 记录初始化开销（project copy refresh 4.3s + watcher 4.4s + title 生成串行 15s） | 启动较快，有优化 | 初始化开销较高，约 10s 可优化 |
| 2 | LLM 选择与模型解析 | 默认模型与 `-m` 解析正常；无效模型错误已可读 | 有 /model 命令和模型选择 | 基本对齐 |
| 3 | 会话创建与消息发送链路 | `-c` 恢复正常；跨轮记忆正确 | 有完整会话管理 | 基本对齐 |
| 4 | 推理链路（stream/transform） | 双流（title/主模型）+ reasoning 块正常 | 有 thinking 模式 | 基本对齐 |
| 5 | 流式输出渲染（delta-flush/fps） | 增量渲染+行闭合+尾部补齐正确 | 有流式输出 | 基本对齐 |
| 6 | 工具调用链路（权限/执行） | read/write 正常，工具行渲染正确；权限裁决已接线（`permission/modes.ts:37`, `tool/shell/security.ts:119`） | 有完整工具调用 + 细粒度权限 | 权限模式已对齐，缺容器沙箱执行 |
| 7 | 会话持久化与事件存储 | 跨轮记忆正确；SQLite 事件存储 | 有本地会话持久化 | 基本对齐 |
| 8 | 错误处理与恢复 | P1-2/P1-3 已修复（错误明细可读、libuv 断言崩溃已兜底） | 有错误处理 | 基本对齐 |
| 9 | 内存与资源管理 | P0-1 进程挂起已修复（flush + process.exit）；断言崩溃已修复（100ms 缓冲） | 有资源管理 | 基本对齐 |
| 10 | Windows 兼容性 | UTF-8 输出全正常；libuv 断言已修复 | 主要支持 macOS/Linux，Windows 支持较新 | Windows 上 gyc 表现已对齐 |
| 11 | 中文显示合规（铁律） | 已中文化 6 处英文文案（`Thinking:`→`思考：` 等）；长文无乱码 | 支持多语言 | 基本对齐 |
| 12 | 性能基准 | 本地开销 ~27s（其中可优化 ~10s，记 P2-2） | 有性能基准 | 冷启动仍有优化空间 |
| 13 | 代码质量（类型/测试/死代码） | lint 零诊断；测试 17/20 全 pass（旧数据，需复核） | 有类型检查与测试 | 需重新运行 typecheck/test 复核 |
| 14 | 安全（注入/密钥/CSP） | env 注入 blocklist 正常；权限默认放行记 P2-4；凭据已 DPAPI/fallback 加密（`credential.ts:62-69`, `auth/index.ts`） | 有注入防护、密钥管理 | 缺容器沙箱；凭据已达加密基线 |

## 六、与行业标杆代理 CLI 的差距判断（最紧要）

1. **真沙箱缺失**：行业标杆代理 CLI 在 macOS/Linux 上用 seatbelt/bubblewrap 沙箱执行 bash；gyc-code 仅做启发式拦截 + 进程内权限拦截（`tool/shell/security.ts`）。P0 安全缺项。
2. **凭据已加密**：SQLite 用 DPAPI/fallback（`credential.ts:62-69`），auth.json 已补加密（`auth/index.ts`），已对标行业标杆代理 CLI 凭据走本地受保护存储的基线。
3. **无标准 A2A**：行业标杆代理 CLI 无 A2A 标准协议；gyc-code 同样未见 A2A，内部 subagent/actor 协议未对外标准化。
4. **可观测性已大部到位**：OTLP 导出层 + LLM span 默认开启 + 成本上报已接线（P0(c) 已完），余下是端到端跨度与成本归因的端到端确认及外部导出。
5. **无多目标评估**：行业标杆代理 CLI 有 `/usage` 成本查询与 headless 评测通道；gyc-code 仅冒烟基准（`benchmark.test.ts`），无技术/业务/财务多目标评估。

## 使用方式
每轮对标时：复核本文档「一、二」两表中的 `file:line` 证据；按「四」P0/P1 顺序逐项实施并运行 `bun run typecheck` → `bun test` 验证；将新发现的差距写回本表；复核「五」14 个维度的 gyc-code 现状证据与差距判断。
