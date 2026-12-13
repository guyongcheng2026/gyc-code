# gyccode 建设历程（HISTORY）

> **定位**：远程知识库的「研发过程」单一事实源。串起 gyccode 从知识库初始化到当前的**阶段时间线 + 里程碑 + 关键决策与教训**，与 `ATLAS.md`（代码全景）互补。
> **同步机制**：标注 `<!-- AUTO:*:BEGIN/END -->` 的数据区由 `scripts/gen-atlas.mjs` 自动生成，**勿手改**；语义区（阶段叙事 / 决策教训）随研发推进手动追加。
> **诚实口径**：里程碑取自 git 提交历史（可复现）；细节以本仓库 `docs/` 各报告与提交信息为准。

---

## 一、规模与提交（自动）

<!-- AUTO:HISTORY_STATS:BEGIN -->
| 指标 | 数值 |
|---|---|
| 总提交数 | 14 |
| 首个提交日期 | 2026-12-13 |
| 最近提交日期 | 2026-12-13 |
| 当前 HEAD | `fb46fd3baa` |

> 采集时间：2026-12-13。
<!-- AUTO:HISTORY_STATS:END -->

## 二、近期里程碑（自动）

<!-- AUTO:MILESTONES:BEGIN -->
### 2.1 月度里程碑（各月首个 feat，正序）

| 月份 | 提交 | 说明 |
|---|---|---|

### 2.2 最近 15 条提交

| 日期 | 提交 | 说明 |
|---|---|---|
| 2026-12-13 | `fb46fd3baa` | fix(tui): 流式 delta 攒批窗口 30ms 改 16ms，对标 pi agent 16ms 流式节奏，降低快速流式输出时的窗口抖动 |
| 2026-12-13 | `3cbf61ea2e` | fix: 静默 dotenv 加载日志；发送提示词失败改为用会话小模型做上下文压缩且不再 orDie；记忆抽取默认模型改为 deepseek-flash |
| 2026-12-13 | `38501ad8d8` | docs: 刷新 ATLAS/HISTORY AUTO 数据区（gen-atlas.mjs 幂等） |
| 2026-12-13 | `9f31bc7410` | fix(tui): 发送前拦截失效模型，避免 session.prompt 500 误导「发送提示词失败」 |
| 2026-12-13 | `974be91dfd` | chore(build): bundle.gen.ts 随官方构建重生成（换行符归一 LF）；同时修复本次会话中断根因——15:34 稳定性修复 ddbc476547 未重建 dist，已重建并验证生效 |
| 2026-12-13 | `ddbc476547` | fix(stability): 会话每隔几分钟中断根因修复及P0/P1/P2缺陷修复 |
| 2026-12-13 | `1df3968099` | Merge branch 'main' of https://github.com/guyongcheng2026/gyc-code |
| 2026-12-13 | `e20421b629` | perf(tui): P1-7 会话切换首屏优先(只等 session+messages, todo/diff 后填; 失败撤销同步标记以便重试) |
| 2026-12-13 | `bf47c527c0` | fix(stability): P1-9 worker 熔断自愈(resetCircuit 重试,不再直接退出丢会话) + 空闲卸载加会话 busy 闸门能力 |
| 2026-12-13 | `6f92703831` | chore: 忽略本地 node/ 运行时目录，避免二进制入库 |
| 2026-12-13 | `0bb4c30e36` | fix(stability): P0-3 事件订阅随 worker 重建自动迁移(修复假死) + P1-10 内存致命前先降载观察窗 |
| 2026-12-13 | `a53967f93f` | fix(stability): P1-11 指令读取失败降级(不再杀整轮) + P1-6 并发许可超时放行(120s) + P2-14 早到降级请求入队 + P2-15 onRenderError 整体护栏 + P2-16 GlobalBus 多信号注销 + P2-17 die 语义显式化 |
| 2026-12-13 | `6f892bfd60` | fix(stability): SQLite 瞬时锁竞争(database is locked/SQLITE_BUSY)判为可恢复, 不再降级退出致会话中断; 测试移植自 C 盘副本未提交改动 |
| 2026-12-13 | `97578d2af5` | fix(stability): P0-2 渲染熔断首次只清计数给恢复机会(二次才降级退出,避免单次抖动丢会话) + P0-4 未知 rejection 连续3次才降级 |

> 完整历史：`git log --oneline`。阶段叙事见「三、阶段叙事」。
<!-- AUTO:MILESTONES:END -->

---

## 三、阶段叙事（语义 · 手动维护）

### 阶段 0 · 知识库初始化（2026-07-02 起）
- 仓库起点为个人知识体系（老三论、电力物资、SAP 后勤等学习笔记，首个提交 `e1308452`），后转向自研编码智能体 `gyccode`。

### 阶段 1 · 内核奠基（2026-08）
- 品牌 `gyccode`、类型清零、安全修复；shell 安全引擎（14 类危险模式）、权限系统（4 模式 + 拒绝追踪）、Hook 系统（9 事件类型）。
- 缓存保持 fork（父子共享 prompt cache）、提示词分片缓存（静态/半静态/动态三层）、自动记忆抽取 + 梦境压缩（dream）、自主循环（卡死检测）、microcompact 策略。
- 多代理 swarm（teammate + coordinator）、MCP（IDE transport + OAuth 生命周期）、5 个内置技能、BriefTool、vim 键位、插件市场 stub。

### 阶段 2 · 对标 Claude Code 起步（2026-08-14 ~ 08-23）
- 首版 CC-BENCHMARK 五维对标 + 22 项提升措施；能力清单覆盖评估（A-G 逐项 + P0/P1/P2 追赶计划）。
- 记忆相关性检索接入系统提示（hermes-bridge 关键词/标签粗筛 + 4KB 预算注入）。

### 阶段 3 · 全面超越计划（2026-08-28 ~ 09）
- 32 维度逐项行动 + 三段执行节奏（第一/二/三梯队）。
- 第一梯队：F3 插件卸载 + F1 技能读写审计、B3 浏览器 PDF 导出 + D2 归因查询 + G3 消息回执。
- 第二梯队：C2 macOS seatbelt 沙箱 + F4 市场包完整性校验 + H1 数据驻留白皮书。
- G4 远程环境管理、H3 桌面版 MVP 方案与启动器骨架。

### 阶段 4 · 追平与超越（2026-12-11 ~ 12-12）
- Claude Code v2.1.88→v2.1.346 版本差距分析；15 项差距全部补齐（P1 auto 权限/动态工作流编排器/hook 调 MCP；P2 递归子代理/跨会话消息/plugin eval/MCP 技能/凭据 mask/桌面轮询/企业 SSO；P3 AOT 二进制/跨项目历史/中途切目录/safe-mode/zip-git 安装）。
- 34/34 维度全部达标或超越（gyccode 7.3 vs 标杆 7.2）。

### 阶段 5 · 安全与合规加固（2026-12-12）
- 9 轮代码审查（近 7 天/30 天/90 天/6 个月/全仓/第 9 轮复核），修复 webhook RCE、沙箱能力门禁、审计哈希链、库加密 fail-closed、等保三级（TOTP/审计留存/空闲超时/存储加密）等。
- 经验沉淀：判死代码须同时检索相对路径/别名（`@/`、`@core/`、`@gyccode/`）与包 exports；给数据模型加时间戳字段须处理存量记录缺失语义。

### 阶段 6 · 产品化与贯通（2026-12-12）
- PPT 对标新增战略级差距页「LLM 绑定（最大不足）」；产品特性新增 Obsidian 贯通（`gyc obsidian link/export`）。
- 产品特性新增微信 clawbot 绑定（`gyc pair`/`gyc gateway`/`gyc send`，iLink 协议）；PPT 41→42 页，操作手册补「十三、Obsidian」「十四、微信 clawbot 网关」。
- 确立「任务完成后四步收尾铁律」（dist → 提交推送 → 知识库 → 文档）。

### 阶段 7 · 全仓审查与知识库体系化（2026-12-12）
- 全仓代码审查（`docs/REVIEW-2026-12-12.md`）：0 高危，安全基线扎实（路径逃逸双重校验/timingSafeEqual/等保强制项均经测试验证）；清理构建残留与镜像缓存约 34MB。
- 知识库体系化：新增 `docs/ATLAS.md`（代码全景单一事实源）+ `docs/HISTORY.md`（建设历程单一事实源）+ `scripts/gen-atlas.mjs`（自动同步引擎，幂等）；四步收尾铁律第 3 步纳入 gen-atlas 刷新。

---

## 四、关键决策与教训（语义 · 手动维护）

### 4.1 架构决策
- **模型无关 + 数据主权**：gyccode 无自有 LLM，以 48 工具零模型假设 / 1402 模型多路由 / learning 微调路线对冲「LLM 绑定」战略差距。
- **Effect 4.0.0-beta.83 锁定**：`Option` 取值用 `getOrThrowWith/getOrElse/match`；`Effect.tryPromise` 的 catch 是 error 通道，降级用 `Effect.catch(() => Effect.succeed(fallback))`。
- **命令注册双白名单**：新增 CLI 须同步 `cli/package.json` exports 与 `generate-command-registry.ts` 两处。
- **bin/gyc 纯净**：CommonJS + Node 启动器，禁 TS 语法、禁 BOM（BOM 会让 shebang 失效）。

### 4.2 工程铁律（谷总确立，已写入 AGENTS.md）
- **四步收尾**（逐项不可省，顺序固定）：① `bun run build`（改 src 必须重建）→ ② 提交推送 + `git rev-parse HEAD origin/main` 核对哈希 → ③ 更新本地 `~/.gyc/memory/gyc-code/gyccode_memory.md` 与远程 `docs/` 对标/状态报告 → ④ 更新 PPT/PDF/操作手册（本地与远程字节一致）。
- **标准验证顺序**：`bun run typecheck` → `bun run test`；对外发布再 `bun run build`。
- **不编造**：源码结论一律带 `file:line`；无法核实写明「未核实」。

### 4.3 踩坑教训
- **dist 陷阱**：`bin/gyc` 只要 `dist/index.js` 存在就优先跑它，只改 `src/` 后直接 `gyc` 命中旧产物；要看源码用 `bun run dev`，要生效先 `bun run build`。
- **PowerShell 中文**：含中文文件一律用 Edit/Write 工具改，禁用 `Get-Content`+`Set-Content` 批量改写（GBK 误解码吞行尾字节）。
- **源码断言测试放宽正则**：须先核实锚点唯一性（如 `TerminalPanel.tsx` 的 `disconnect()` 有 3 处，裸 `/\.disconnect\(\)/` 被前者命中致断言恒真）。
- **webapp 测试读源码**：`import.meta.url` 在 jsdom 下非 file 协议，用 `__dirname` + `resolve(__dirname, 文件名)`。
- **环境性测试失败**：`src/tui/theme/syntax-style-owner.test.tsx` 曾因依赖 `createTestRenderer` 字符帧捕获，无 TTY 环境渲染空白而失败（非代码回归）；**2026-12-12 查明其根因实为 drizzle-orm 版本漂移**——恢复锁定版后该测试随全量 2747 pass 通过（2,757 例 0 失败）。因此无 TTY 环境测试失败须先排除「依赖版本漂移」再判「环境性」。
- **垃圾检查与构建流程互斥教训（2026-12-12）**：把 `dist.tmp` 加入 `check-workspace-junk.mjs` 硬拦截后，`git commit` 被 pre-commit 拦截——因为 `dist.tmp` 是 build.mjs 的固定临时目录，Windows 下 `renameSync` EPERM 回退 `cpSync` 后 bun 进程句柄占用，同进程内无法可靠清理，**每次 build 后必然残留**。这使「bun run build → git commit」铁律流程自相矛盾。已把它移出 `JUNK_DIRS`，改由 build.mjs 重试清理（3 轮）+ 残留告警兜底。原则：垃圾检查只拦**累积型未知残留**（`__pycache__`/`*.log`/`*.bak`），不拦**固定单一构建中间目录**；新增拦截模式前，必须先跑一次 build 确认不会自伤。
- **依赖锁定漂移教训（2026-12-12）**：提交 `af417a08` 把铁律锁定的 `drizzle-orm 1.0.0-rc.2` 误降为 `^0.45.4`（源码引用的 `effect-core/node-sqlite/migrator.utils` 等 1.x 子路径全找不到），引发**全仓 258 个 typecheck 错误**且带了 3 处中文注释乱码，数月未被发现——因为验证流程未把 typecheck 纳入标准步骤。教训：① 铁律锁定版本（effect/drizzle）任何改动须显式说明并跑 `bun run typecheck`；② 标准验证顺序 typecheck → test 不可省；③ pre-commit 的类型门禁对 `git add` 后的工作区生效，但若提交时 resolved 版本被覆盖（`bun add`/`bun install` 重解析），须以 `bun.lock` 为准复核。

### 4.4 待办与方向
- 手册「十三、Obsidian」「十四、微信」两章目前直接改 docx 追加，`gen_manual_docx.py` 源脚本未含，重新生成会丢失——后续应补进 `scripts/manual/manual_content_4.py` 的 `closing()`。
- 战略级「LLM 绑定」差距：模型无关架构 + learning 微调 + 与厂商共建（不计入 34 维技术评分）。
- P2 marketplace（插件市场治理层）/ P3 IDE bridge / Vim 引擎 / 后台任务体系（详见 `docs/compose/` 与对标报告）。
