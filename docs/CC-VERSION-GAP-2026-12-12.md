# Claude Code 版本差距分析：v2.1.88 → v2.1.346（2026-12-12）

## 一、版本事实

| 项 | 结论 | 依据 |
|---|---|---|
| **v2.1.88 发布日期** | **2026-03-30**（UTC 23:53；部分媒体按 3/31 报道） | 官方 changelog 提交时间、多站日报 |
| **v2.1.88 主要特性** | 无闪烁渲染（`CLAUDE_CODE_NO_FLICKER=1`）、`PermissionDenied` hook、命名 subagents @ 提及、30+ bug 修复 | 官方 changelog |
| **截至 2026-12-12 最新版本** | **v2.1.346（2026-12-11 发布）** | aiticker / ai-news 追踪；部分站点因抓取延迟仍显示 2.1.341（12-09） |
| **版本跨度** | **258 个补丁版本**、约 **255 天**（平均 1.6 天/版） | 版本号差 + 时间差 |

> 注：`v2.1.88` 是对标方案（2026-08 归档）采用的反编译口径版本。本报告以其为基线。

## 二、8 个月演进差距（按主题，含版本号）

### 1. 多代理与工作流（变化最大）

| 新能力 | 版本 | 日期 |
|---|---|---|
| **动态工作流 Dynamic workflows**：Claude 编写协调脚本，跨多个子代理后台执行（整库审计/大迁移） | 2.1.150–157 | 05-25 |
| **Agent view**：一屏管理全部会话（运行中/等待输入/已完成），后台会话无终端继续跑 | 2.1.139 | 05-11 |
| **/goal**：设置完成条件，跨多回合持续工作直至条件满足 | 2.1.139 | 05-11 |
| **跨会话消息**：ListAgents 发现会话 + SendMessage 互发 | 2.1.224 | 08-03 |
| 子代理可生成子代理（后台链最多 5 层）；subagents 后台默认 | 2.1.166–176 / W27 | 06-08 / 06-29 |
| `/workflows` 恢复失败/中断的工作流（已完成 agent 不重跑） | 2.1.345 | 12-10 |
| `/tasks` 汇总定时任务、`/loop` 唤醒、goal、fork | 2.1.329 | 11-23 |
| 技能"Run in background" | 2.1.337 | 12-04 |

### 2. Code Mode（范式级）

| 新能力 | 版本 | 日期 |
|---|---|---|
| **Code Mode（实验性）**：Claude 编写 JavaScript 调用自身工具，从"工具调用"转为"脚本编排" | 2.1.323 | 11-12 |
| Code Mode 接入 agent teams、`/background`、`/fork`、远程控制 | 2.1.326 / 2.1.339 | 11-16 / 12-07 |
| Code Mode 支持 Bedrock / Agent Platform / Foundry / Claude Platform on AWS | 2.1.331 | 11-23 |

### 3. 沙箱与安全

| 新能力 | 版本 |
|---|---|
| **auto mode 成为默认权限模式**：后台安全检查分类器替代权限提示（先 Opus 4.7/4.8，后扩至 4.6/5.x 与第三方 provider） | W32 / 2.1.328 |
| 沙箱凭据 **mask**：沙箱内读哨兵副本，出口代理替换真值；默认不读已存 SSH/云凭据 | W32 / 2.1.341 |
| `permissions.denyInsteadOfPrompting`（应弹窗的直接拒绝）；auto mode hard deny 规则 | 2.1.319 / W19 |
| 修复只读 Bash 绕过沙箱、`cp`/`mv` deny 规则失效、MCP OAuth 跨域泄 token | 2.1.321 |
| Linux 强制系统 `bwrap`/`socat`；macOS `sandbox.allowNewRepositories` | 2.1.346 |
| 企业托管：`lockedEffortLevel`、`managed.require_loaded_settings`、网关审计含 IP/UA | 2.1.340 |

### 4. IDE 与桌面端

| 新能力 | 版本 |
|---|---|
| **Claude Code Desktop**：macOS/Linux(beta, W27)/Windows ARM(`/desktop`, 2.1.334) | 06–12 月 |
| Desktop 内置浏览器（Claude 读/点外部站点）、iOS Simulator 面板、computer use 后台运行 | W28 / W30 / 2.1.340 |
| VS Code 新外观、查看最近终端命令与标签页的工具、聊天 Ctrl+F、保存即接受 diff | 2.1.339 / 2.1.345 / 2.1.337 |
| Web 版新外观（会话侧栏、拖放布局） | W17 |

### 5. 模型与推理

| 新能力 | 版本 |
|---|---|
| 模型代际：Opus 4.8（W22）→ Sonnet 5 默认（W27）→ Opus 5（W30）→ Fable 5.1/5.2（1M 上下文，W36/2.1.321） | 05–11 月 |
| `/effort` 滑块与 effort 等级（含 xhigh）、fast mode、`fallbackModel` 三个备用模型 | 2.1.339 / W22 / W24 |
| 安全标记消息自动降级切换模型（Fable 5.2→5.1） | 2.1.345 |

### 6. 插件与 MCP

| 新能力 | 版本 |
|---|---|
| 插件 zip 归档与 URL 安装；终端内 `/plugin install <git地址>` 即装即用 | W19 / 2.1.337 |
| **plugin eval**：对插件跑测试集打分 | W37 |
| **MCP 服务器自带 skills（beta）**：以 `server:skill` 出现在 `/` 菜单 | 2.1.332 |
| MCP tasks 后台化、`mcp add --web`（claude.ai connector）、`add-json -` 从 stdin 读配置 | 2.1.319 / 2.1.335 / 2.1.327 |
| `plugin.json` engines 版本约束；`/plugin` Built-in 标签页 | 2.1.323 / 2.1.333 |

### 7. 技能与 Hook

| 新能力 | 版本 |
|---|---|
| **hook 可直接调用 MCP 工具**（`type: "mcp_tool"`） | W17 |
| `PreSkillShellCommand` hook（技能加载时拒绝内联 shell）、`Interrupt` hook 事件 | 2.1.332 / 2.1.335 |
| hooks 可获取 `model` 与 `context_window` | 2.1.345 |
| **Mods API 平台化**：`session.load`/`ui.key`/`$.http.stream`/`$.process`/`$.fs` CAS | 2.1.333 |
| Agent SDK hook `onFailure: "block"` | 2.1.317 |

### 8. 性能与渲染

| 新能力 | 版本 |
|---|---|
| `/compact`、auto-compact、`/rewind` 直接写摘要（省草稿步） | 2.1.341 |
| 大文件多次编辑内存优化（-1GB+）、超大文件 diff 提速、Windows 每会话内存 -25% | 2.1.340 / 2.1.341 |
| 全屏 Shift-click 选文本；超长 diff 只显行数（`ctrl+o` 展开） | 2.1.345 / 2.1.336 |
| 启动提示符提前最多 2 秒 | 2.1.345 |

### 9. 平台与部署

| 新能力 | 版本 |
|---|---|
| **企业身份**：Workforce Identity（Vertex）、Microsoft Entra ID（Foundry）登录，替代 gcloud/az | 2.1.345 |
| **全平台 AOT 预编译二进制**（忽略 BUN_INSPECT 等） | 2.1.339 |
| Self-hosted runner：`/readyz`、密钥到期告警、会话排队指标 | 2.1.341 / 2.1.345 |
| Claude Tag（Slack）GA；Claude in Chrome GA | 2.1.345 / W27 |

### 10. 其他

`/cd` 中途切目录（W24）、`--safe-mode`（W24）、`/theme` 自定义主题（W17）、`/usage` 合并 `/cost`+`/stats`（W17）、Ctrl+R 跨项目历史搜索（W19）、`/autofix-pr`、`/team-onboarding`、Ultraplan 云规划（W15）。

## 三、对 gyccode 的改进评估（结合仓库现状核查）

| # | Claude Code 新能力 | gyccode 现状（核查） | 价值 | 建议优先级 |
|---|---|---|---|---|
| 1 | **auto mode 默认权限**（后台安全检查替代提示） | 5 种模式（default/acceptEdits/bypass/plan/dontAsk），**无 auto**；已有 classifyCommand 危险分级 + 三平台沙箱 | ★★★ | **P1**：复用危险分级+沙箱，实现"沙箱内自动放行、沙箱外询问"的 auto 模式 |
| 2 | **动态工作流**（运行时编排脚本跨子代理） | compose 七段（静态提示词）+ swarm 规划，**无运行时编排** | ★★★ | **P1**：在 compose 之上加编排脚本执行器 |
| 3 | **hook 调用 MCP 工具** | hooks 仅 command 类型 | ★★ | **P1**（工作量小）：hook 增 `type: mcp_tool` |
| 4 | **递归子代理（5 层）** | task fork 一层 | ★★ | P2：递归深度控制 + 预算 |
| 5 | **跨会话消息（ListAgents/SendMessage）** | swarm 进程内回执 schema，**无跨进程总线** | ★★ | P2：基于 SQLite/HTTP 做会话总线 |
| 6 | **Agent view / 多会话面板** | TUI 单会话 + fork | ★★ | P2：TUI 多会话视图 |
| 7 | **/goal 持续目标** | todo/task 无完成条件判定 | ★★ | P2：todo 上增加判定循环 |
| 8 | **plugin eval** | 2580 例测试体系，无插件评测 | ★★ | P2：`gyc plugin eval`（对插件跑测试集） |
| 9 | **MCP 服务器自带 skills** | MCP 工具与 skills 分离 | ★★ | P2：MCP 工具暴露为技能 |
| 10 | **沙箱凭据 mask** | 三平台沙箱，无凭据遮罩 | ★★ | P2：沙箱内凭据读替换哨兵值 |
| 11 | **/compact 直接写摘要** | 三档缓存+压缩，含草稿步 | ★★ | P2：省草稿步（性能） |
| 12 | **桌面端**（Desktop/iOS 模拟器/computer use） | H3 方案+启动器骨架 | ★★ | P2：Tauri MVP 落地 |
| 13 | **企业身份 SSO**（Workforce Identity/Entra ID） | provider API key/OAuth | ★★ | P2：企业 SSO 接入 |
| 14 | **AOT 二进制** | Bun 打包 dist | ★ | P3：`bun build --compile` |
| 15 | Ctrl+R 跨项目历史、`/cd`、`--safe-mode`、`/theme` | 部分缺 | ★ | P3（易做，逐个补） |
| 16 | 插件 zip/URL/git 安装、`mcp add --web` | 有 npm 包安装 | ★ | P3 |
| 17 | Mods API 平台化 | 声明式插件（commands/skills/agents/MCP/hooks） | ★ | 不需要（路线不同，声明式更安全） |
| — | **Code Mode** | **已有 `src/codemode`（interpreter/stdlib/tool-runtime，6947 行）** | — | **差距小**：核查工具覆盖与稳定性即可 |
| — | denyInsteadOfPrompting / hard deny | dontAsk 模式等价 | — | 已具备 |
| — | Linux bwrap 强制 | 已有 bubblewrap 沙箱 | — | 已具备（可选强制化） |
| — | Vim 可视模式、/usage 合并 | 已实现 | — | 已具备 |
| — | 三平台沙箱、三档缓存 | 已实现（本对标基线） | — | 已具备 |

## 四、结论与建议路线

- **差距本质**：v2.1.88 之后的演进集中在四件事——**权限自动化（auto mode）、编排运行时（动态工作流 + Code Mode）、多端与企业化（Desktop/SSO/托管设置）、生态分发（MCP skills/plugin eval/zip 安装）**。
- **gyccode 的优势区**：Code Mode 已有、三平台沙箱已有、声明式插件与 2580 例测试体系成熟——不是"从零追"，而是"补 3 个高价值缺口"。
- **建议 P1（4 周）**：① auto 权限模式；② 动态工作流编排器；③ hook 调用 MCP 工具。
- **建议 P2（8 周）**：递归子代理、跨会话消息、plugin eval、MCP skills、凭据 mask、桌面版 MVP、企业 SSO。
- **P3**：AOT 二进制、跨项目历史、/cd、--safe-mode、zip/git 插件安装。

> 数据来源：官方 changelog（code.claude.com/docs/en/changelog）、官方 What's new 周报（W15–W37）、GitHub Releases 追踪站（aiticker/ai-news/claude-news）。版本日期以官方 changelog 提交时间为准。
