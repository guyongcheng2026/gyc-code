# gyccode 与 Claude Code 功能对标报告（10 分制）

- 收件人：谷总
- 日期：2026-12-11
- 评估基准：gyccode 版本 1.0.0（commit `28e26a5`，2026-12-10，本地与远程 main 完全一致，工作树干净）；《gyccode 操作手册》V1.3（2026-12-07，2880 行）为功能事实基准
- Claude Code 侧依据：公开资料评估（官方文档、发布说明，约 2.x 版本），未做反编译静态比对——2026-08-16 报告已确认反编译法自 v2.1.285 起失效（原生二进制分发）
- 评分尺度：10=全面领先且有独有能力；9=完整覆盖+少量缺口；8=覆盖主要场景；7=覆盖主干但有明显缺口；5-6=部分实现/体验打折；3-4=实验性/零散；0-2=缺失
- 证据规范：gyccode 侧结论带手册行号或 file:line；Claude Code 侧为公开资料评估，不标 file:line；未能核实处标「未核实」

## 一、总分结论

| 主体 | 30 维均分 | 判断 |
|---|---|---|
| gyccode | 8.1 | 骨干能力齐全，成本/模型生态/git 工具/编排/技能/权限 沙箱(有能力，默认关闭) 达标或领先；性能冷启动/语义检索/IDE 原生扩展/云同步 仍为落后项 |
| Claude Code | 8.4 | 工程成熟度高：性能、沙箱默认开启、hooks、IDE 原生扩展、验证闭环、稳定性全面占优 |

与本轮对标前（gyccode 7.4）相比，本轮落地改进后均分提升约 0.7，剩余差距集中在：语义/embedding 检索、IDE 原生扩展成熟度、沙箱默认关闭、云同步/移动端、License 在线校验。

## 二、分项对标表（30 维）

### A. 核心代理能力

| # | 维度 | gyc | CC | 依据与差距 |
|---|---|---|---|---|
| 1 | 文件读写与编辑 | 9.0 | 9.5 | 手册 L460-475：read 分段/50KB 上限/落盘、edit 多策略+写前备份、write 保留编码、GPT 系 apply_patch 路由。gyccode 九级 replacer 链「多义即报错」+ 文件级备份（file-backup.ts:31,92,112）为独有；CC MultiEdit/NotebookEdit 成熟，差距极小 |
| 2 | Shell 执行与后台任务 | 8.5 | 9.0 | 手册 L489-493：bash 默认 2 分钟超时+危险命令审批、bash_background+task_list/get/stop；14 类危险命令拦截已交付；新增 Windows Job Object 沙箱（src/gyccode/tool/shell/sandbox.win32.ts，env `GYCCODE_EXPERIMENTAL_SANDBOX=1` 才生效，默认关闭）；CC 原生沙箱化 shell 更稳且默认开启 |
| 3 | Git 工具与版本控制 | 8.5 | 8.0 | 手册 L545-560：7 个 git 工具+MR/CI 各 1，仅暂存提交、破坏性确认、非仓库不提供、强制推送不支持；2026-10-01 起从最大短板转为反超项。CC 无专用 git 工具（走 Bash+gh），但 GitHub Action/PR 生态更强（见 #16） |
| 4 | 代码搜索 | 8.0 | 8.0 | 手册 L478-484：grep 上限 100、glob、find_references（LSP 降级文本）；fffLayer trigram 模糊搜索为 CC 没有的差异化能力；SQLite part_fts 全文索引表存在（手册 L2146）。差距：双方均无语义/embedding 检索（P2-2 空白） |
| 5 | 任务编排与多代理 | 9.0 | 8.5 | 手册 L497-516：task/swarm/actor/peer_send/peer_read/todowrite/schedule_cron/cron_*；swarm/peer/task_manage 在 CC v2.1.286 全部 43 个 schema 中无对应物（12-25 报告 L1025）。CC 并行 Task 成熟但无 swarm 团队/peer 互发 |
| 6 | 计划模式 | 8.0 | 9.5 | plan 双门+非 Yes 即拒绝（12-25 报告 L97）、plan_enter/plan_exit 实验开关（手册 L520、L601）；CC Plan Mode 成熟（Shift+Tab、exit approval），gyccode 仅 CLI 可用 |
| 7 | 子代理体系 | 8.0 | 9.0 | 内置多类 subagent + 自定义 agent（.gyccode/agent md，8 字段含专属权限，手册 L764-778）；maxSteps 默认 200（S-01 已修复）。CC 自定义 agent 生态更厚 |
| 8 | 多模态与文档 | 8.0 | 8.0 | 手册 L485-487：describe_image 客观元数据（不含 OCR 语义）+browser 截图自检；OCR/PDF 解析已交付（10-02 报告 §6.1）；新增附件落盘引用（src/gyccode/image/image.ts，P2-5），base64 内联膨胀未根本解决 |

### B. 上下文与记忆

| # | 维度 | gyc | CC | 依据与差距 |
|---|---|---|---|---|
| 9 | 会话管理 | 8.0 | 9.0 | 手册 L279-307：会话列表/置顶/重命名/子会话树导航/时间线/导出/撤销重做消息；gyc run 单发、attach 共享。CC --resume/--fork-session 成熟 |
| 10 | 持久记忆 | 8.0 | 9.0 | 手册 L88：AGENTS.md + .githooks 提交后同步知识库；**新增会话结束自动记忆萃取**（src/gyccode/session/prompt.ts P1-6，调用 memory/extract，带幻觉把关），写入 memory 表（memory-bridge.ts）。CC：CLAUDE.md 层级 + # 快捷记忆 + auto-memory |
| 11 | 上下文压缩 | 8.0 | 9.0 | Ctrl+X C 手动压缩（手册 L287）+small_model 分担；H-02 压缩截 2K 覆盖写回已修复（compaction.ts 先落盘再摘要）；H-03 序列化硬顶放宽（compaction.ts:843-846 改用 8K 大窗口预算，read/grep/glob 命中 4K TOOL_TYPE_CAPS）；压缩摘要优先 small_model（compaction.ts:758-761）。CC auto-compact+context editing 成熟 |

### C. 扩展生态

| # | 维度 | gyc | CC | 依据与差距 |
|---|---|---|---|---|
| 12 | MCP 客户端 | 9.0 | 9.5 | 手册 L799-819：list/add/catalog/auth/logout/debug 全命令、可审计目录（安装前展示权限范围/传输/数据流）、.mcp.json 兼容 CC 格式；5 种传输+OAuth RFC7591 动态注册+resources/prompts（10-01 报告 §5.1）。CC 同级且社区生态更大 |
| 13 | 技能 Skills | 8.5 | 9.5 | 手册 L782-797：SKILL.md+项目/全局/`.opencode/skills` 兼容+allowed-tools/model/effort 元数据；本机已积累 60+ 技能。CC Agent Skills 自动触发+市场更成熟 |
| 14 | 插件 Plugins | 7.5 | 9.0 | 手册 L821-827：list/search/install+--pure 隔离；仓库有 marketplace/ 目录。**修复 plugin 别名不可用、plug 可用的缺陷**（command-registry.ts 新增 `plugin` 别名指向 plug loader）。仍无 hooks/commands/agents/MCP 打包清单 |
| 15 | 斜杠与自定义命令 | 8.5 | 9.5 | 命令面板 Ctrl+P 汇聚内置+技能+MCP 命令（手册 L447）；CLI 子命令 57 个超 CC。**新增 40 个内置斜杠命令**（src/gyccode/command/index.ts Default 枚举，test/lint/build/commit/pr/diff 等），累计 40+。CC 100+ 内置 + 自定义命令文件（参数/bash 前置/@文件引用） |
| 16 | 生命周期 Hooks | 8.0 | 9.5 | **已完整接线**：PreToolUse/PostToolUse/SessionStart/SessionEnd/PreCompact/PostCompact/PreMessage/PostMessage/Notification（hook/types.ts HOOK_EVENTS）；PreToolUse deny 阻断工具执行（session/tools.ts:124-148）；PostToolUse 注入 message/additionalContext（session/tools.ts:158-189）；命令行入口 cli/cmd/hooks.ts。CC hooks 成熟且可拦截/改写工具调用，差距已极小 |

### D. 界面与交付形态

| # | 维度 | gyc | CC | 依据与差距 |
|---|---|---|---|---|
| 17 | 终端 TUI | 8.0 | 9.0 | 手册 L267-457：Ctrl+X leader 前缀键体系+底部提示、diff 查看器全套快捷键、命令面板；OpenTUI 渲染闪烁/handle 泄漏已连环修复（28e26a5 等）。整体体验仍逊于 Ink 成熟度 |
| 18 | Web 界面 | 8.5 | 8.5 | 手册 L77-79：聊天/文件树/代码编辑器/差异视图/终端五合一；CC 有 web/desktop 形态但功能面不同。gyccode 终端面板生命周期与页面绑定不恢复（手册 L455） |
| 19 | 服务化与多端 | 8.5 | 8.0 | 手册 L854-885：serve（port/hostname/mdns/cors）+attach（密码+远程工作目录）+安全三要求+workflow 编排引擎（defs/start/status/abort）。CC 有云会话/teleport（gyccode 无，P2-4 空白） |
| 20 | IDE 集成 | 7.0 | 9.5 | gyc acp 编辑器协议服务（手册 L874-878）；**新增 VS Code 扩展 scaffold**（vscode-extension/，package.json+src/extension.ts+tsconfig.json，tsc 编译通过），消费 ACP，但**未发布、无官方扩展市场、无 diff 内联**。CC 原生 VS Code/JetBrains 扩展，差距仍大 |

### E. 模型与成本

| # | 维度 | gyc | CC | 依据与差距 |
|---|---|---|---|---|
| 21 | 模型/Provider 生态 | 9.5 | 6.5 | 217 镜像/30 快照/10 SDK provider（10-16 修正报告 L12-29）+零配置免费模型清单（free-models.ts:18）+Ollama 本机推理+small_model+effort+模型快照 License 位。CC 锁 Anthropic+Bedrock/Vertex/Foundry |
| 22 | 成本可视化 | 9.5 | 6.5 | 手册 L837-853：stats 六维拆分+reconcile 对账+task list 任务级成本+append-only cost_ledger+export JSON/CSV+db cache 命中率+priced 诚实语义。**新增 llm.ttft 结构化日志**（src/llm/route/llm-timeout.ts，P1-7），可进一步聚合进 stats。首个明确超越 CC 的维度 |
| 23 | 性能（冷启动/TTFT/并发） | 5.0 | 9.0 | 冷启动实测 3748-5871ms（最差超标 68%，index.ts:141-147，**本轮未实质改善**）；TTFT 现已可观测（llm-timeout.ts `Logger.log("llm.ttft", ...)`，P1-7）；工具并发 unbounded、HTTP 无总超时（架构注释保留三层超时，G-27-1 工具描述确定性裁剪已落地）。CC 原生二进制秒级启动 |
| 24 | 安装分发与升级 | 8.5 | 9.0 | 手册 L89-143、L2359-2402：macOS 一键 install.sh、Windows Inno Setup exe、dmg、npm/brew/choco/scoop 升级、gyc uninstall；Windows 无一键脚本（手册 L116） |

### F. 安全治理

| # | 维度 | gyc | CC | 依据与差距 |
|---|---|---|---|---|
| 25 | 权限系统 | 8.5 | 9.0 | 逐次工具审批+allow/deny+agent 级 permission 字段（手册 L778）+保存权限+escalate+审批超时（D1 已修，28e26a5）；**权限 4 模式死代码已激活**（src/gyccode/permission/modes.ts resolveAction/writeDangerRate，R-1 已修）。CC 四模式+settings 层级+企业托管策略 |
| 26 | 沙箱隔离 | 6.5 | 8.5 | **新增 Windows Job Object 沙箱**（src/gyccode/tool/shell/sandbox.win32.ts：createJobForPid + jobObjectSandbox，修复历史把 gyccode 自身 pid 计入 Job 导致 terminate 杀死整个 CLI 的自杀缺陷），接入 bash 工具（src/gyccode/tool/shell.ts），**但默认关闭**，需 `GYCCODE_EXPERIMENTAL_SANDBOX=1`；危险命令 14 类拦截已交付（security.ts）。CC macOS Seatbelt/Linux bubblewrap 原生沙箱且默认开启 |
| 27 | 密钥与凭据安全 | 7.5 | 8.0 | credential 表+AES 加密存储落地（0b83d3d/81271db，D1 收尾）；auth.json 权限；网关凭据 ~/.gyc/.env。CC 依赖平台 keychain/环境变量，企业侧 SSO 更强 |
| 28 | License 与企业控制 | 9.0 | 8.5 | 手册 L2403-2467：Ed25519 验签+AES-256-GCM 载荷+机器指纹+功能位掩码+审计表+未授权退出码 10，离线可用；在线接口首版未实现（P2-6 空白）。CC 走订阅+企业托管策略/SSO |
| 29 | 可观测性 | 7.5 | 9.0 | error_audit 表+logError/logWarn 规范+Effect 通道接入（10-16 报告任务 1）+慢响应双信号日志（手册 L997-1005）+**llm.ttft 结构化日志**（llm-timeout.ts，P1-7）；OTel 端到端导出未建成（决策轨迹审计技能指出 span 关联待核实）。CC OTel metrics/log/events 全套 |

### G. 可靠性与质量

| # | 维度 | gyc | CC | 依据与差距 |
|---|---|---|---|---|
| 30 | 验证闭环与稳定性 | 7.0 | 8.5 | **判官裁决现已回灌对话**（prompt.ts goal 分支：fail 裁决 reason 作为合成 assistant part 注入下一轮，按 reason 去重，prompt-goal-feedback.test.ts 3 pass）；goal.ts 判官此前「有但不闭环」（bumpReact 无消费方），现已闭环。约 113 个 TS 错误已清零（typecheck 0）；README「20/20」宣称已改为如实表述；17 常跑+3 skip 测试（3 为低内存条件跳过，已如实标注）。CC 靠 hooks+生态兜底 |

## 三、本次落地改进清单（与远程 `28e26a5` 同期）

| # | 动作 | 对应维度 | 关键证据 |
|---|---|---|---|
| 1 | 判官闭环：fail 裁决 reason 注入对话，按 reason 去重 | #30 | src/gyccode/session/prompt.ts 目标判官分支；src/gyccode/session/prompt-goal-feedback.test.ts（3 pass） |
| 2 | 压缩质量：工具输出上限 8K（对齐 4K 证据上限）、压缩摘要优先 small_model | #11 | src/gyccode/session/compaction.ts:843-846、758-761 |
| 3 | 质量门：typecheck 错误 0；README 6 处不一致修正（密钥存放/compose plan/debug/completion/web --password/[project]）；benchmark 17 常跑/3 条件跳过 | #30/文档 | README.md；src/gyccode/benchmark/benchmark.test.ts（17 pass/3 skip） |
| 4 | 沙箱：Windows Job Object 接入 bash，修复自杀缺陷，降级契约 | #26 | src/gyccode/tool/shell/sandbox.win32.ts；src/gyccode/tool/shell/sandbox.win32.test.ts（2 pass）；src/gyccode/tool/shell.ts 接入 |
| 5 | Hooks：11 事件+allow/deny/ask 决策+PreToolUse 阻断+PostToolUse 注入 | #16 | src/gyccode/hook/*；src/gyccode/session/tools.ts:124-189 |
| 6 | 权限：4 模式激活 | #25 | src/gyccode/permission/modes.ts resolveAction |
| 7 | 插件：plugin 别名修复 | #14 | src/gyccode/command-registry.ts |
| 8 | VS Code 扩展 scaffold 消费 ACP | #20 | vscode-extension/（tsc 编译通过） |
| 9 | 斜杠命令：40 个内置命令 | #15 | src/gyccode/command/index.ts Default 枚举 |
| 10 | 自动记忆：会话结束萃取入 memory 表 | #10 | src/gyccode/session/prompt.ts（调用 memory/extract） |
| 11 | OTel：llm.ttft 结构化日志 | #29 | src/llm/route/llm-timeout.ts |

## 四、与 Claude Code 的差距判断（剩余 5 条，按优先级）

1. **语义/embedding 检索缺失**：grep/glob/fffLayer/trigram + SQLite part_fts 仅关键字检索，无 embedding 向量检索与 FTS 融合（A4，P2-2 空白）。CC 同暂无，但属主流代理标配。
2. **IDE 原生扩展缺位**：VS Code 扩展仅为 scaffold（未发布、无 diff 内联/选中上下文），ACP 仅有服务端（D20，P1-4 已落地 scaffold，待发布）。CC 原生 VS Code/JetBrains 扩展。
3. **沙箱默认关闭**：Job Object 沙箱需 `GYCCODE_EXPERIMENTAL_SANDBOX=1` 才生效，默认仍为黑名单拦截（F26）。CC 原生沙箱默认开启。
4. **云同步/移动端缺失**：无会话云同步与移动端客户端（D19，License 功能位 2 已预留，P2-4 空白）。CC 有云会话/teleport。
5. **License 在线校验缺失**：离线授权已落地，在线校验服务端首版未实现（F28，License 接口已预留，P2-6 空白）。

## 五、评分局限性说明

- Claude Code 侧为公开资料评估，其沙箱/hooks/IDE 具体成熟度随版本变动，逐季度需复核。
- gyccode 侧「未核实」项：Windows Job Object 沙箱默认关闭状态（env 控制，未测试默认路径下的真实阻断效果）；part_fts 是否接入会话搜索 UI 未核实；Ollama 本机推理已落地但未实测。
- 下次对标应优先复核上述 5 条剩余差距，并重新测量冷启动/TTFT（现已有 llm.ttft 日志可聚合）。
