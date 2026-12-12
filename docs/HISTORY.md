# gyccode 建设历程（HISTORY）

> **定位**：远程知识库的「研发过程」单一事实源。串起 gyccode 从知识库初始化到当前的**阶段时间线 + 里程碑 + 关键决策与教训**，与 `ATLAS.md`（代码全景）互补。
> **同步机制**：标注 `<!-- AUTO:*:BEGIN/END -->` 的数据区由 `scripts/gen-atlas.mjs` 自动生成，**勿手改**；语义区（阶段叙事 / 决策教训）随研发推进手动追加。
> **诚实口径**：里程碑取自 git 提交历史（可复现）；细节以本仓库 `docs/` 各报告与提交信息为准。

---

## 一、规模与提交（自动）

<!-- AUTO:HISTORY_STATS:BEGIN -->
| 指标 | 数值 |
|---|---|
| 总提交数 | 1239 |
| 首个提交日期 | 2026-07-02 |
| 最近提交日期 | 2026-12-12 |
| 当前 HEAD | `e30450ad` |

> 采集时间：2026-12-12。
<!-- AUTO:HISTORY_STATS:END -->

## 二、近期里程碑（自动）

<!-- AUTO:MILESTONES:BEGIN -->
### 2.1 月度里程碑（各月首个 feat，正序）

| 月份 | 提交 | 说明 |
|---|---|---|
| 2026-08 | `3d87adb6` | feat(gyc-cli): 品牌化落地 + LLM 层切换为复用 gyc TUI 的 @gyccode/llm |
| 2026-09 | `f30dd748` | feat(tui): 斜杠命令补全改为英文名+中文注释并按使用频率置顶 |
| 2026-10 | `78b14d43` | feat: 简化 Ctrl+P 连接提供商为一键自动连接 |
| 2026-11 | `60f13f49` | feat: 吸收上游可适用修复（P0-P1） |
| 2026-12 | `e30450ad` | feat: P1-1 记忆Provider抽象 + P1-2a 沉淀双触发 + P1-3 /review 已验证vs仅读过 + P1-5b 委派钩子 + P2-9 记忆写审批门 |

### 2.2 最近 15 条提交

| 日期 | 提交 | 说明 |
|---|---|---|
| 2026-12-12 | `e30450ad` | feat: P1-1 记忆Provider抽象 + P1-2a 沉淀双触发 + P1-3 /review 已验证vs仅读过 + P1-5b 委派钩子 + P2-9 记忆写审批门 |
| 2026-12-12 | `33a7414c` | feat: P1-5a 压缩前记忆抽取(on_pre_compress) + P2-7 学习图谱(gyc learning graph) + P2-8 profile 隔离(GYCCODE_PROFILE) |
| 2026-12-12 | `876561ed` | feat(learning): P1-4 技能 description<=60 硬校验 + P2-6 技能库备份(保留5份) + P2-10 记忆字符预算显示 |
| 2026-12-12 | `c4b4c008` | docs: ATLAS 数据区刷新（源码 1803 文件/工具 58，含 verify 与 memory 工具） |
| 2026-12-12 | `f9c9c7c7` | docs: P0-1/2/3 落地记录（验证账本+收尾守卫/记忆工具/寒暄跳过）+ 既有 flaky 说明 |
| 2026-12-12 | `d583b080` | feat(memory): P0-3 寒暄跳过（isTrivialPrompt，含中文高频词；预取已由 query 键控 LRU+TTL 承担） |
| 2026-12-12 | `e2649c91` | feat(memory): P0-2 agent 可调用记忆工具 memory_search/memory_read（只读，复用 memory-bridge 检索） |
| 2026-12-12 | `3bba52f8` | feat(verify): P0-1 验证证据账本+收尾守卫（被动记录 typecheck/test/build/lint 结果；改完代码无新鲜证据时一次有界追问，纯文档豁免） |
| 2026-12-12 | `47c0320d` | docs: 新增 hermes-agent v0.21.0 实测借鉴评估与 P0 落地计划（记忆/自我进化/PDCA 逐项对比+file:line 证据） |
| 2026-12-12 | `b7666fd2` | docs: PPT 新增特性页「PDCA 自我循环与持久性记忆」(42->43 页, 借鉴 Hermes)+手册第十五章+对标报告第十一章 |
| 2026-12-12 | `6e40d4b4` | docs: REVIEW 状态表更新 Issue4/5 已落地+网关核查结论, HISTORY 补 junk 检查与构建互斥教训, ATLAS/HISTORY 数据区刷新 |
| 2026-12-12 | `6ebab0f8` | fix: Issue4 eval收敛(最小tokenizer替代new Function)+Issue5 junk增强+build重试清理; 网关send缺配置错误路径修复(config kind) |
| 2026-12-12 | `ed234de2` | docs: 更新 REVIEW 修复结果(36419cd3)+HISTORY drizzle漂移教训+ATLAS/HISTORY 数据区刷新 |
| 2026-12-12 | `36419cd3` | fix: 修复 REVIEW-2026-12-12 五项 - 依赖 CVE(cross-spawn 7.1.2)+drizzle-orm 恢复铁律锁定版(修复258类型错误)+乱码注释+opentui 补丁锚点适配0.9.17+junk检查增强 |
| 2026-12-12 | `100217d8` | docs: 全仓代码审查报告 REVIEW-2026-12-12（0高危+5项待办，清理34MB残留）+ ATLAS/HISTORY 同步 |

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
