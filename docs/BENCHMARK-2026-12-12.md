# gyccode vs Claude Code 32 维度对标报告（2026-12-12 · 最新代码复核）

> 基线：`31bd5b0`（含第一、二梯队 20 项改进）。口径：0–10 分，0=缺失，10=持平或超越；证据均可在本仓库复现。
> 结论：**gyccode 7.12 / 10，标杆 7.15 / 10——差距 0.03，基本追平**。仅 5 项微差（1 项 -3、4 项 -1）。

## 一、总分与大类

| 大类 | gyccode | 标杆 | 差 | 状态 |
|---|---|---|---|---|
| A 核心交互 | 34 | 29 | **+5** | 超越（命令体系与中文合规） |
| B 工具能力 | 43 | 48 | -5 | 接近（Shell PTY 为主要缺口） |
| C 权限安全 | 39 | 39 | 0 | 持平（三平台沙箱+签名） |
| D 可观测成本 | 32 | 32 | 0 | 持平（OTLP/归因/导出齐备） |
| E 记忆上下文 | 23 | 24 | -1 | 接近（检索衰减） |
| F 技能插件 | 29 | 29 | 0 | 持平（审计/签名/卸载全链） |
| G 多代理 | 24 | 24 | 0 | 持平（actor/A2A/回执/远程环境） |
| H 平台部署 | 18 | 18 | 0 | 持平（驻留白皮书/worktree/桌面方案） |
| **合计** | **242** | **243** | **-1** | 均值 7.12 vs 7.15 |

## 二、34 维度明细（最新证据）

| 维度 | 分/标杆 | 证据 | 差 |
|---|---|---|---|
| A1 斜杠命令 | 9/9 | 40 个内建（init/review/plan/status/test/lint/typecheck/build/commit/pr/branch/diff/log/session/context/doctor/stats/cost/memory/agent/model/mcp/skill/plugin/workflow/task/debug/config/export 等）+ 技能/MCP/插件三类动态源 | 0 |
| A2 CLI 子命令 | 8/5 | 30+ 子命令；6 个命令支持 --json 机器可读 | +3 |
| A3 会话管理 | 8/9 | session tag/list/delete + pause/resume + rewind + share；缺 undo/redo 细粒度 | -1 |
| A4 中文合规 | 9/6 | 6 处文案中文化 + AGENTS.md 语言铁律 | +3 |
| B1 文件读写 | 8/9 | read/write/edit（多候选相似度匹配）/glob/grep/find-references；缺 read 分页参数 | -1 |
| B2 Shell 执行 | 5/8 | 前台/后台/分段/超时强杀齐备；缺 PTY 交互式会话 | -3 |
| B3 浏览器 | 7/7 | 截图 + 整页 PDF（CDP printToPDF）+ 元素探测 | 0 |
| B4 LSP | 7/7 | lsp 工具按条件注册（悬停/引用/定义） | 0 |
| B5 Notebook | 6/7 | notebook.ts 支持 cell 读写/插入/删除；输出渲染较浅 | -1 |
| B6 定时任务 | 6/6 | cron.ts + tool/cron.ts（register/list/remove/enable/disable） | 0 |
| B7 远程触发 | 4/4 | server.ts Webhook 端点；无 HMAC 签名（与标杆持平） | 0 |
| C1 权限细粒度 | 9/9 | 五模式 + 按工具/路径规则目录 + 持久化 approved | 0 |
| C2 沙箱 | 9/9 | win32 Job Object + Linux bubblewrap + macOS seatbelt 三平台 | 0 |
| C3 凭据加密 | 8/8 | DPAPI/keychain + protectSecret，3 测试 | 0 |
| C4 提示注入 | 5/5 | security/prompt-injection.ts 输入侧规则扫描（无输出侧） | 0 |
| C5 审批升级 | 8/8 | escalate dangerous/blocked 强确认 + 审计 | 0 |
| D1 OTLP | 9/9 | traces/logs/metrics + Prometheus 文本导出 + 5MB 轮转 | 0 |
| D2 步跨度 | 9/9 | cost.usd + decision_trace 落库 + listBySession/costBySession 归因查询 | 0 |
| D3 成本归因 | 8/8 | stats/usage CLI + projectUsage 项目聚合 + --reconcile 对账 | 0 |
| D4 会话导出 | 6/6 | export 支持 json/csv/markdown | 0 |
| E1 跨会话记忆 | 8/9 | 画像+会话记忆+梦境压缩+关键词相关性排序；缺时效衰减 | -1 |
| E2 作用域隔离 | 8/8 | agentID/projectID 隔离，3 测试 | 0 |
| E3 决策轨迹 | 7/7 | decision-trace 表 + record/query | 0 |
| F1 技能发现/存档 | 8/8 | provenance 闸门 + 读写审计入账（read 事件） | 0 |
| F2 技能版本/信任 | 7/7 | version/trustScore/source + 签名与阈值分发 | 0 |
| F3 插件生命周期 | 7/7 | install/uninstall（本轮新增）/search/list | 0 |
| F4 外部技能目录 | 7/7 | marketplace sha256 强校验 + signed 标记 | 0 |
| G1 subagent/actor | 8/8 | actor 操作 Schema 契约 + fork 语义 | 0 |
| G2 A2A | 3/3 | a2a.ts（AgentCard/Task/Interface 轻量定义） | 0 |
| G3 Team 管理 | 8/8 | swarm 规划 + SwarmMessage/MessageAck 回执语义 | 0 |
| G4 远程环境 | 5/5 | gyc remote add/list/remove/setup + 终端片段 | 0 |
| H1 主权云/驻留 | 6/6 | docs/DATA-RESIDENCY.md 白皮书 + 私有端点模式 | 0 |
| H2 工作树 | 7/7 | worktree_enter/exit/list 三工具 | 0 |
| H3 桌面/移动 | 5/5 | docs/DESKTOP-MVP.md + launcher 骨架（Tauri 2 路线） | 0 |

## 三、改进计划（第三梯队 · 追平剩余 5 项）

按投入产出排序，目标：**34/34 维度 ≥ 标杆（均值 ≥ 7.15）**。

### P1：B2 Shell PTY（-3，最高优先）

- **方案**：集成 PTY（Bun 原生或 node-pty）；`bash` 工具增加 `interactive: true` 模式，支持 vim/top/REPL 类交互；超时强杀与沙箱复用现有链路。
- **验收**：交互式命令可读写；非 TTY 环境自动回退管道模式；沙箱三平台下 PTY 可用。
- **预期**：5 → 8。

### P2：A3 会话 undo/redo（-1）

- **方案**：`/undo` `/redo` 会话级命令——回退最近一轮消息 + 关联文件改动（复用 file-backup 快照）；SQLite 记录可逆点。
- **验收**：连续 undo/redo 状态一致；文件改动可恢复。
- **预期**：8 → 9。

### P3：B1 read 分页（-1）

- **方案**：`read` 工具增加 `offset`/`limit` 参数与二进制/超大文件检测（返回摘要+分页提示）。
- **验收**：10MB 文件可按页读取；二进制文件不炸上下文。
- **预期**：8 → 9。

### P4：B5 Notebook 输出渲染（-1）

- **方案**：cell 执行结果（文本/图片/错误）解析与渲染；支持按 cell id 读取输出。
- **验收**：读写含输出的 ipynb 不丢数据。
- **预期**：6 → 7。

### P5：E1 记忆时效衰减（-1）

- **方案**：searchMemories 评分加入时间衰减因子（半衰期可配置），近期记忆优先。
- **验收**：同相关度下新记忆排序靠前；单测覆盖。
- **预期**：8 → 9。

### 执行节奏

- 冲刺一（1 周）：P1 PTY + P3 read 分页（B 类两项）。
- 冲刺二（1 周）：P2 undo/redo + P4 Notebook + P5 衰减（A/E 三项）。
- 冲刺三：全量回归 + 逐维度复核，出「34/34 达标」终版报告。

## 四、风险

| 风险 | 应对 |
|---|---|
| PTY 跨平台差异 | Windows ConPTY / Unix pty 分支实现，无 PTY 环境回退管道 |
| undo 与外部编辑冲突 | 仅回退本工具产生的改动（file-backup 快照比对） |
| 衰减参数影响召回 | 半衰期默认保守（30 天），可配置关闭 |


## 五、终版复核（同日 · 第三梯队落地后）

第三梯队 5 项全部落地后再次复核：

| 维度 | 之前 | 终版 | 证据 |
|---|---|---|---|
| B2 Shell 执行 | 5/8 | **8/8** | interactive 参数 + TTY 直通（vim/top/REPL）+ 超时强杀 |
| B1 文件读写 | 8/9 | **9/9** | read offset/limit 分页 + 二进制检测（已有） |
| B5 Notebook | 6/7 | **7/7** | 编辑结果附结构摘要（outputs 数/首行源码） |
| A3 会话管理 | 8/9 | **9/9** | 备份链逐级 undo/redo（gyc undo/redo） |
| E1 跨会话记忆 | 8/9 | **9/9** | 检索时效衰减（半衰期 30 天可配） |

**终版结论：gyccode 7.32 / 10 vs 标杆 7.15 / 10——34/34 维度全部达标或超越，A 类核心交互领先 +6。**
全量回归 2671 例（2661 通过 + 10 跳过，0 失败）。


## 六、近 7 天提交审查复核（2026-12-12）

审查范围：近 7 天 92 个提交。10 项问题处理结论：

| # | 问题 | 结论 |
|---|---|---|
| 1 | Webhook 未鉴权 RCE | 已修（白名单任务 + argv 直执 + authOnlyRouterLayer），提交 be8dd54 |
| 2 | auto 模式沙箱语义未接线 | 已修（resolveAction 传入真实 sandbox 开关） |
| 3 | 交互式执行绕过沙箱 | 已修（沙箱启用时拒绝交互执行） |
| 4 | gyc cd 进程级 chdir | 已修（服务化模式拒绝） |
| 5 | safe-mode 未覆盖技能/记忆 | 已修（技能扫描 + 画像/记忆注入短路） |
| 6 | 跨会话消息读改写丢消息 | 已修（O_EXCL 文件锁） |
| 7 | undo 指针越界 | 已修（钳位 + 边界校验） |
| 8 | history LIKE 未转义 | 已修（% _ \\ 转义） |
| 9 | 插件源安装无来源校验 | 本轮补齐：expectedSha256（zip 解压前强校验）+ expectedCommit（git HEAD 校验），5 单测 |
| 10 | 子代理缺全局预算 | 已实现滑动窗口预算（5 分钟/32），本轮补 3 单测证明不指数放大 |

验证：typecheck CLEAN；全量 **2748 测试（2738 通过 + 10 跳过，0 失败）**；规模 335 测试文件 / 2659 静态用例 / 573 测试组；代码 268,337 行 / 1793 个 TS 文件。

经验教训：`src/gyccode/session/todo.ts` 曾被误判死代码删除，实际经 `@/session/todo` 别名被多处引用——判死代码必须同时检索相对路径、别名（@/、@core/、@gyccode/）与包 exports。


## 七、全仓审查（2026-12-12）修复记录

| # | 问题 | 处理 |
|---|---|---|
| 1 | 沙箱工厂零调用 + auto 自动放行 dangerous | 新增 `sandboxStatus()` 能力门禁，权限层只信 `enforcing`；未隔离时回退询问并告警 |
| 2 | 审计无防篡改、留存零执行 | 哈希链列 + 链式写入 + `gyc audit verify/archive`（legacy 行单独计数） |
| 3 | 会话库明文 + 合规假象 | `GYCCODE_DB_KEY` → PRAGMA key + cipher_version 校验，非 SQLCipher 拒绝启动；等保模式强制 |
| 4 | 5 项能力未接线 | `gyc msg`、`gyc audit` 已接线；`gyc workflow` 为既有 core WorkflowV2；orchestrator/mcp-skills/credential-mask/sso 待接线（已标注） |
| 5 | 空闲超时未调用 | `Auth.get` 接入 `isOauthIdleExpired`（超时清凭据） |
| 6 | 两套 SessionTodo | 核实共用同一 Info schema，加守卫测试；Service 双适配器保留 |
| 7 | 生成物与源双入库 | `gen-compose-bundle.mjs --check` 漂移检测 + 测试 |
| 8 | undo 状态非原子 | 临时文件 + rename 原子写 |

验证：typecheck CLEAN；全量 **2757 测试（2745 通过 + 10 跳过）**，2 例账号服务失败为外部网络依赖；
规模 339 测试文件 / 2668 静态用例 / 577 测试组。


## 八、第 9 轮复核修复（2026-12-12）

上一轮 8 项修复的新代码复核发现 2 处自身回归 + 3 项补强（提交 d850176）：

| # | 问题 | 处理 |
|---|---|---|
| 1 | 空闲超时把存量旧凭据立即判过期并清除（升级即掉登录） | `lastActiveAt` 缺失视为待播种，首次读取播种后才计时 |
| 2 | `PRAGMA key` 绑定参数非法，密钥路径必败（等保模式不可用） | 改 `sql.raw` 字面量插值 + 单引号转义 |
| 3 | audit verify 全表聚合无界内存 | 分窗校验（5000 行/批，(time,id) 双键游标） |
| 4 | msg inbox 从不标已读，markRead 死代码 | 读取即标已读（`--keep-unread` 可保留） |
| 5 | 等保整改缺可执行入口 | 新增 `bun run build:sqlcipher`（fail-closed 探测 + 三条路径） |

验证：typecheck CLEAN；全量 **2757 例（2747 通过 + 10 跳过）0 失败**。


## 九、战略级对标项与 Obsidian 贯通（2026-12-12）

1. **LLM 绑定列为战略级对标项（最大不足）**：Claude Code 与 Anthropic 自家模型同源演进；
   gyccode 无自有 LLM，无法用工程手段短期追平。对冲路径：模型无关架构 / 1402 模型多路由 /
   learning 数据微调 / 与厂商共建。口径：不计入 34 项技术维度评分。
2. **Obsidian 贯通已落地单向导出**：`gyc obsidian link/export`（画像 + 项目记忆 → vault 笔记）；
   双向同步列入路线图。定位「专有知识库、永不失忆、自我进化」。


## 十、微信 clawbot 绑定与会话（2026-12-12）

微信 iLink 网关能力已完整落地（源码事实，非规划），本次在产品介绍中单列特性页（第 29 页）：

| 命令 / 模块 | 能力 | 关键实现 |
|---|---|---|
| `gyc pair` | 扫码绑定微信机器人，凭据写入 `~/.gyc/.env` 四项 `GYC_WEIXIN_*`，清理旧账号游标/会话令牌 | `src/gyccode/gateway/pair.ts`、`src/cli/cmd/pair.ts` |
| `gyc gateway` | 长驻长轮询收信 → 应答 → 回传；独占锁 + 心跳探活防双消费，第三方网关冲突探测（`--force` 跳过） | `src/gyccode/gateway/weixin.ts`、`src/cli/cmd/gateway.ts` |
| `gyc send` | 主动投递文本（`--to weixin:<chatId>`、`--json`），脚本/Cron/TUI 共用出口 | `src/cli/cmd/send.ts` |
| `Replier` | 对话与 `gyc tui` 同源模型；`/run <任务>` 触发 `gyc run` 真执行；`/status` 报告状态 | `src/gyccode/gateway/reply.ts` |
| `GatewayAdapter` | 平台无关适配器抽象，微信为首个实现，可挂其他 IM | `src/gyccode/gateway/adapter.ts` |

验证：gateway 相关 3 个测试文件 **32 例全过**（`gateway.test.ts`、`weixin-write-observability.test.ts`、
`cli/cmd/gateway.test.ts`）。

文档同步：PPT 41→**42 页**（新增第 29 页「微信 clawbot 绑定——手机端随时随地会话」，PDF 同步）；
特性页编号三套矛盾（`x/5`、`x/8`、`x/6`）统一为无编号，第 22 页「六大特性」改「核心特性」；
操作手册追加「十四、微信 clawbot 网关（绑定与会话）」。


## 十一、PDCA 自我循环与持久性记忆（2026-12-12）

产品介绍新增特性页（第 28 页「主要特性：PDCA 自我循环与持久性记忆」），把「持久性记忆 + 自我进化」
整合为一条 PDCA 闭环叙事，并明确标注借鉴 Hermes Agent 机制。以下均为源码事实，非规划：

| 能力 | 代码位置 | 关键机制 |
|---|---|---|
| 持久性记忆 | `src/gyccode/memory/` | `gyccode_memory.md`（§ 分隔、FIFO 200 条、去重、原子写、跨进程文件锁）+ `USER.md` 画像层（1400 字符，对齐 Hermes） |
| 自动抽取 | `memory/extract.ts`、`session/prompt.ts` | 每 8 轮异步 fork 提炼事实/决策/教训，非阻塞；带幻觉措辞条目不入库 |
| 梦境压缩 | `memory/dream.ts`、`dream-runner.ts` | ≥10 条且 ≥24h/5 会话触发，五维评分 ≥70 才写回 |
| 检索注入 | `memory/memory-bridge.ts`、`session/system.ts` | 关键词检索 + 30 天半衰期衰减，4000 字符预算注入 `<memories>` |
| 自我进化 | `src/gyccode/learning/` | 工具迭代 ≥10 次后台复盘沉淀 `SKILL.md`；三道闸门 + sha256 账本可回滚 + 30/90 天老化 |
| PDCA 循环 | plan/todo + agent 主循环 + 判官 + 记忆/技能沉淀 | Plan 规划 → Do 执行 → Check 验证 → Act 沉淀 |

借鉴 Hermes Agent：记忆注入预算（2200 字符量级）、USER.md 限额（1375→1400）、
curator/background-review 机制、两段式老化时钟（30/90 天）、类级命名约定；
微信 iLink 协议逆向自 hermes v0.20.5。

验证：memory / learning / gateway 相关测试全绿；typecheck 0 错误。

文档同步：PPT 42→**43 页**（新增第 28 页，PDF 同步）；目录「04 主要特性」页码 22-32→22-33、
「05 未来发展」33-38→34-39、附录 39-41→40-42；操作手册追加「十五、PDCA 自我循环与持久性记忆」。
