# hermes-agent v0.21.0 借鉴评估（实测）

> 评估日期：2026-12-12　｜　评估对象：本机正在运行的 hermes-agent **v0.21.0**
> 实测环境：进程 PID 9312/13500；源码 `D:\hermes\hermes-agent`（pip editable）；
> 数据 `HERMES_HOME=D:\hermes`（`memories/MEMORY.md` 2385B、`USER.md` 1478B、`skills/` 数百技能、
> `verification_evidence.db`、`state.db` 51MB）。
> 方法：只读实测源码 + 对照 gyccode 现有实现，逐项给出"值得借鉴 / 已对齐 / 不照搬"结论。
> 原则：所有结论附 hermes 源码 file:line 证据；gyccode 侧均经实测核实，不臆断。

---

## 一、记忆系统

| hermes 做法（证据） | gyccode 现状（证据） | 结论 |
|---|---|---|
| **冻结快照 + prefix cache 保护**：`MEMORY.md`（agent 笔记）/`USER.md`（用户画像）会话启动时作为冻结快照进系统提示；中途写入只落盘、不改提示（`tools/memory_tool.py:2-5`） | ✅ 会话级冻结注入（`src/gyccode/session/prompt.ts` 注入段、`session/system.ts` 的 `SystemPrompt.memory`） | 已对齐 |
| **§ 分隔 + 字符预算 + 去重**：`ENTRY_DELIMITER="\n§\n"`、`memory_char_limit=2200`/`user_char_limit=1375`、顺序保序去重（`tools/memory_tool_store.py:22,77-81,130`；`config.yaml` L421） | ✅ 同 § 分隔、`MEMORY_MAX_ENTRIES=200`、去重、原子写、文件锁（`memory/memory-bridge.ts:107,176`；`memory/file-lock.ts`） | 已对齐（gyccode 即照此建模） |
| **可插拔 Provider**：`MemoryProvider` ABC，同一时刻仅一个外部 provider（honcho/hindsight）+ 内置常驻；生命周期 initialize→system_prompt_block/prefetch/queue_prefetch/sync_turn→shutdown（`agent/memory_provider.py:58-165`；`agent/memory_manager.py:120-163`） | ❌ 单体实现，无后端抽象 | **值得借鉴（P1）** |
| **异步预取**：`queue_prefetch` 每轮后台召回、下一轮 `prefetch` 消费（必须快，用缓存）（`memory_provider.py:94-100`） | ❌ 每轮同步 `searchMemories`（`memory-bridge.ts:369`） | **值得借鉴（P0）** |
| **寒暄跳过**：`TRIVIAL_PROMPT_RE`/`is_trivial_prompt`——`hi/thanks/ok` 及斜杠命令不触发召回（`memory_provider.py:40-55`） | ❌ 无 | **值得借鉴（P0，低成本）** |
| **压缩前抽取洞察**：`on_pre_compress(messages)` 结果喂入摘要提示（`memory_provider.py:140-142`） | ❌ 无压缩时洞察钩子 | 值得借鉴（P1） |
| **父侧观察子代理**：`on_delegation(task,result)`（`memory_provider.py:144-145`） | ❌ 子代理结果不入记忆（有 `tool/subagent-budget`、`tool/task.ts`、`tool/actor.ts`） | 值得借鉴（P1） |
| **会话边界抽取**：`on_session_end` 仅在真实会话边界触发，非每轮（`memory_provider.py:129-130`） | ✅ 每 8 轮抽取 + dream（`memory/extract.ts`、`dream.ts`） | 机制不同，gyccode 更连续 |
| **agent 可调用记忆工具**：`memory_search`/`memory_read`/`task_list`/`actor_status`（`SOUL.md` 明示） | ❌ 仅系统提示注入 + `gyc memory` CLI（`src/cli/cmd/memory.ts`），**无 agent 主动检索工具**（`src/gyccode/tool/` 下无 memory.ts） | **值得借鉴（P0）** |
| **记忆写审批门**：`write_approval` 可暂存待批（`memory_tool.py:64-78`；`config.yaml` L421 `write_approval:false`） | ❌ 无 | 可选（P2） |
| **字符预算显示**：`1,234/2,200`（`memory_tool_store.py:173-179`） | ❌ 无 | 可选（P2） |
| **多 profile 隔离**：ContextVar 作用域 HERMES_HOME（`memory_manager.py:61-64`） | ❌ 单 profile（按项目目录隔离） | 可选（P2） |

---

## 二、自我进化

| hermes 做法（证据） | gyccode 现状（证据） | 结论 |
|---|---|---|
| **每轮后 fork 后台复盘**：`run_conversation` 后起守护线程，fork 子代理回放对话问"该存什么技能/记忆"；写库不碰主会话与缓存；继承 live runtime 命中同一 prefix cache；dispatch 侧工具白名单（`agent/background_review.py:1-6`） | ✅ 有 learning/（`src/gyccode/learning/`），但**仅会话退出触发**（迭代≥10，`learning/trigger.ts`） | **值得借鉴（P1）**：改"每轮+退出"双触发，并借前台优先取消握手 |
| **`/review` 独立全权限评审子代理**：明确要求"**已验证 vs 仅读过**"、文件/行号缺陷、verdict（`agent/review_engine.py:28-35`） | ❌ 无独立评审子代理 | **值得借鉴（P1）** |
| **curator 空闲触发、无 cron**：7 天间隔/2h 空闲，只归档不删除，pinned 免疫，fork 用 aux client（`agent/curator.py:1-7,28-29`） | ✅ 已建模（`learning/lifecycle.ts` 30/90 天） | 已对齐 |
| **pinned 后台写保护**：后台复盘不得写 pinned 技能（无用户在环，比前台更严，issue #25839）（`agent/learning_mutations.py:112-124`） | ⚠️ 有 pinned 免疫老化；**未确认后台复盘写保护** | 值得借鉴（P1）：需核查补强 |
| **curator 备份**：`.curator_backups` 保留 5 份（`config.yaml` L452 `backup.keep:5`） | ⚠️ 有 sha256 账本可回滚（`learning/ledger.ts`），无定期快照 | 值得借鉴（P2） |
| **`/learn` 技能创作硬标准**：description **≤60 字符**（系统提示截断、超长永不路由）、author 不用环境派生、platforms 声明、section 顺序、来源卫生（丢 bidi/零宽字符防 Trojan Source）（`agent/learn_prompt.py:11-133`） | ⚠️ `learning/review-prompt.ts` 有约束，未确认 60 字符硬校验 | 值得借鉴（P1） |
| **learning_graph（journey）**：技能 + `MEMORY.md`/`USER.md` 为一等节点，memory→skill 词面链接，可编辑/删除（`agent/learning_graph.py:1-6`；`agent/learning_mutations.py`） | ❌ 无可视化/编辑界面 | 可选（P2） |

---

## 三、PDCA 循环

| 阶段 | hermes 做法（证据） | gyccode 现状（证据） | 结论 |
|---|---|---|---|
| **Plan** | `/plan` 零引擎零工具足迹的纯提示注入（prompt-cache 安全），产出存 `.hermes/plans/*.md`；任务拆 2-5 分钟、精确路径、可复制代码、**每任务附精确验证命令 + TDD**（`agent/plan_prompt.py:1-56`） | ✅ plan 代理 + todo（`tool/plan.ts`、`tool/todo.ts`） | 值得借鉴（P1）：每任务强制附验证命令 |
| **Do** | agent 主循环 + 工具注册表 | ✅ 对齐（`session/prompt.ts` 主循环、`tool/registry.ts`） | — |
| **Check** | **① 证据账本**：SQLite `verification_events`，按 lint/typecheck/build/format/test 分类记 exit_code+输出摘要，被动不阻塞、不把局部检查升级为"全绿"（`agent/verification_evidence.py:1-3,35-81`）<br>**② 收尾守卫**：改完代码想收工但无新鲜证据→有界追问；纯文档改动豁免（`agent/verification_stop.py:1-3,18-36,50-76`）<br>**③ 验证运行器**：bootstrap→build→test→就绪探测→teardown（移植 grok-cli）（`agent/verify/runner.py:1-6,26`） | ❌ **实测确认无**：无 `verify_on_stop`/`verification_evidence`；仅 AGENTS.md 纪律 + todo 关闭≥3 项提醒（`tool/todo.ts` 的 `VERIFY_REMINDER_CLOSED_THRESHOLD`） | **值得重点借鉴（P0）**：PDCA 最大短板 |
| **Act** | turn_finalizer：预算汇总/轨迹保存/持久化/记忆与技能复盘（`agent/turn_finalizer.py:1-5`） | ✅ 记忆抽取/dream/技能复盘 + **四步收尾铁律** | 已对齐，gyccode 铁律更硬 |

---

## 四、gyccode 更优 / 不应照搬

1. **四步收尾铁律**（dist→提交推送→知识库→文档）：hermes 无显式对应，是 gyccode 流程资产，保留。
2. **`scripts/gen-atlas.mjs`** 幂等自动刷新 ATLAS/HISTORY：hermes 无等价物。
3. **dream 机制**（五维质量校验 ≥70、30 天半衰期时间衰减，`memory/dream.ts`、`memory-bridge.ts:362`）：hermes 的 `curator.consolidate` **默认关闭**（`curator.py:32,128-130`），gyccode 的 dream 更成体系。
4. **Obsidian 单向导出**（专有知识库、永不失忆）：hermes 无。
5. hermes 的 `verify_on_stop`、`consolidate` **默认均关闭**——gyccode 单人开发者场景可默认更积极，不必照抄默认值。
6. 注意：`D:\hermes\AGENTS.md` 写的是 `mimocode` 路径，属模板残留，**不是设计点**。

---

## 五、借鉴清单

### P0（直接补短板）
1. **验证证据账本 + 收尾守卫**：改完代码无新鲜 typecheck/test 证据时，收尾前触发一次有界追问；纯文档改动豁免。
2. **agent 可调用的 `memory_search`/`memory_read` 工具**：从"被动注入"升级为"主动检索"。
3. **记忆异步预取 + 寒暄跳过**（`queue_prefetch` + `is_trivial_prompt`）。

### P1（架构与质量）
4. 记忆 Provider 抽象（`MemoryProvider` 接口，便于换后端）。
5. 后台复盘双触发（每轮 + 退出）+ 前台优先取消握手 + pinned 后台写保护。
6. `/review` 独立评审子代理（强制区分"已验证 vs 仅读过"）。
7. `/learn` 的 description ≤60 字符硬校验。
8. `on_pre_compress` / `on_delegation` 钩子。

### P2（体验）
9. curator 定期备份（保留 N 份）、learning_graph 可视化、多 profile 隔离、记忆写审批门、字符预算显示。

---

## 六、P0 落地计划

> 目标：三项 P0 均为**增量、可独立回滚**，不动现有记忆/learning 主链路语义。
> 每项完成后按四步收尾铁律走：build → typecheck+test → 提交推送 → 知识库/文档。

### P0-1 验证证据账本 + 收尾守卫

| 项 | 内容 |
|---|---|
| 新建 | `src/gyccode/verify/evidence.ts`——SQLite 表 `verification_events`（`session_id, root, command, canonical_command, kind, scope, status, exit_code, output_summary, created_at`）与 `verification_state`（`session_id, root, last_event_id, last_edit_at, changed_paths_json`）；`classifyCommand(cmd)` 识别 lint/typecheck/build/format/test；`recordVerification()`；`getLatestEvidence()`/`hasFreshEvidence()`；常量 `MAX_EVIDENCE_AGE_DAYS=30`、`MAX_EVENTS_PER_SESSION_ROOT=100` |
| 新建 | `src/gyccode/verify/stop-guard.ts`——`shouldNudgeVerification({changedPaths,lastEditAt,evidence})` 返回追问文本或 null；纯文档扩展名（`.md/.txt/.log/.csv/.tsv` 等）豁免；配置 `agent.verify_on_stop`（`false`\|`true`\|`"auto"`） |
| 修改 | `src/gyccode/tool/shell.ts`（shell 执行结果处调用 `recordVerification`）；`src/gyccode/session/prompt.ts`（turn 结束前调用 stop-guard，注入一次有界追问）；`src/core/v1/config/config.ts`（新增配置项 schema） |
| 测试 | `verify/evidence.test.ts`（命令分类、新鲜度、30 天过期、每 root 上限）；`verify/stop-guard.test.ts`（文档豁免、无证据触发、有证据不触发、`auto` 模式消息面关闭） |
| 风险 | 复用现有 SQLite（session 存储已用 drizzle/SQLite）；被动记录不阻塞主循环；默认值建议 `"auto"`（交互式开、消息面关），可配置关闭 |

### P0-2 agent 可调用记忆工具

| 项 | 内容 |
|---|---|
| 新建 | `src/gyccode/tool/memory.ts`——`MemorySearchTool`（参数 `{query, limit?}`，调 `memory-bridge.searchMemories`）、`MemoryReadTool`（参数 `{key?}`，调 `readMemories`）；**只读**，写入仍走 `gyc memory write`（避免 agent 乱写；如需写可另开 `memory_write` 且默认关闭） |
| 修改 | `src/gyccode/tool/registry.ts` 注册两个工具；必要时在 `session/system.ts` 提示中说明可用 |
| 测试 | `tool/memory.test.ts`（检索命中、空结果、limit 生效、只读不落盘） |
| 风险 | 工具数量增加会占 schema 预算，需纳入现有工具启用条件（toolset 门控） |

### P0-3 异步预取 + 寒暄跳过

| 项 | 内容 |
|---|---|
| 修改 | `src/gyccode/memory/memory-bridge.ts`——新增 `isTrivialPrompt(text)`（移植 hermes `TRIVIAL_PROMPT_RE` 语义）；新增预取缓存（每轮结束后台 `searchMemories` 写入缓存，下一轮 `formatMemoriesForPrompt` 优先消费） |
| 修改 | `src/gyccode/session/prompt.ts`——注入处改为消费预取缓存；寒暄/斜杠命令跳过检索 |
| 测试 | `memory/memory-bridge.test.ts` 补 `isTrivialPrompt` 用例（`hi`/`thanks`/`/cmd` 命中；`k8s`/`yolo`/`note` 不命中）；预取缓存命中/失效用例 |
| 风险 | 缓存需与会话/项目绑定，避免串味；`invalidateMemoryCache` 时同步清理预取 |

### 验收（四步铁律）
1. `bun run build` 通过；
2. `bun run typecheck` 0 错误 + `bun test` 全绿（含新增用例）；
3. git 提交推送，`git rev-parse HEAD origin/main` 三方一致；
4. 更新 `~/.gyc/memory/gyc-code/gyccode_memory.md` 与 `docs/`（gen-atlas 刷新 ATLAS/HISTORY）；
5. 若计入产品特性，同步 PPT/手册。

---

## 附录：hermes 关键源码索引

| 模块 | 路径 | 作用 |
|---|---|---|
| 记忆接口 | `agent/memory_provider.py:58-165` | Provider ABC（prefetch/queue_prefetch/sync_turn/on_pre_compress/on_delegation/on_session_end） |
| 记忆管理 | `agent/memory_manager.py:120-163` | 工具注入、超时（5s drain / 8s prefetch）、ContextVar 隔离 |
| 记忆存储 | `tools/memory_tool_store.py:22,77-81,130` | § 分隔、2200/1375 预算、去重 |
| 记忆工具 | `tools/memory_tool.py:2-5,64-78` | 冻结快照、写审批门 |
| 后台复盘 | `agent/background_review.py:1-6` | 每轮 fork、不碰主会话缓存 |
| 评审子代理 | `agent/review_engine.py:28-35` | "已验证 vs 仅读过" |
| curator | `agent/curator.py:1-7,28-29,128-130` | 空闲触发、30/90 老化、consolidate 默认关 |
| 技能创作 | `agent/learn_prompt.py:11-133` | description ≤60、来源卫生 |
| 学习图谱 | `agent/learning_graph.py:1-6` | journey 节点 |
| 验证账本 | `agent/verification_evidence.py:1-3,35-81` | 被动证据账本 |
| 收尾守卫 | `agent/verification_stop.py:1-3,50-76` | verify_on_stop |
| 验证运行器 | `agent/verify/runner.py:1-6,26` | bootstrap→build→test |
| 计划模式 | `agent/plan_prompt.py:1-56` | 零引擎计划注入 |
| 收尾 | `agent/turn_finalizer.py:1-5` | 预算/轨迹/记忆技能复盘 |

---

## 七、P0 落地记录（2026-12-12）

### P0-1 验证证据账本 + 收尾守卫 —— 已完成（提交 `3bba52f8`）

| 项 | 实现 |
|---|---|
| 新建 `src/gyccode/verify/evidence.ts` | 命令头分类（`classifyVerificationCommand`：tsc/mypy/eslint/ruff/prettier/vitest/pytest/vite 及 `bun|npm|pnpm|yarn|npx|uv run` 脚本，按段扫描，`git commit -m "fix test"` 不误判）；JSON 账本 `~/.gyc/verify/evidence.json`（原子写 + `FileLock`），按 30 天 / 每会话 100 条 / 全局 1000 条裁剪；失败静默（绝不阻塞主流程） |
| 新建 `src/gyccode/verify/stop-guard.ts` | `shouldNudgeVerification`（代码改动后才追问；文档/数据扩展名豁免；文件去重截断 8 个）、`buildVerificationNudge`、`extractChangedPaths`（edit/write 取 `filePath`，apply_patch 解析 `*** Add/Update/Delete File`）、`verifyOnStopEnabled`（true/false/"auto"，auto 仅主会话） |
| 接线 | `tool/shell.ts` 主结果返回前被动记录证据；`session/prompt.ts` 循环退出前（`break` 之前）注入一次有界追问并 `continue`（`verifyNudged` 保证每轮最多一次）；`config.ts` 新增 `verify.on_stop` |
| 测试 | 27 例（分类/裁剪/存储读写、文档豁免/新鲜度/截断/part 解析/auto 语义） |

> 与 hermes 的差异（有意）：未用 SQLite（gyccode 数据库层是 Effect+drizzle，接入重、需迁移），改用 JSON 账本 + 既有 `FileLock`，风险更低、可独立回滚。

### P0-2 agent 可调用记忆工具 —— 已完成（提交 `e2649c91`）

- 新建 `src/gyccode/tool/memory.ts`：`memory_search`（`{query, limit}`，复用 `searchMemories`，limit 夹取 1–20）、`memory_read`（`{key?}`，复用 `readMemories`），均**只读**，写入仍走 `gyc memory write`。
- 注册 `tool/registry.ts`（`Effect.all` 映射 + `builtin` 数组）；`registry-builtin.test.ts` 一致性断言通过。
- 踩坑：项目用 **Effect v4 beta**，`Effect.catchAll` 不存在 → 必须用 `Effect.catch`。

### P0-3 寒暄跳过 —— 已完成（提交 `d583b080`）

- 新增 `memory-bridge.ts: isTrivialPrompt`（移植 hermes `TRIVIAL_PROMPT_RE`，锚定 + 仅尾部标点；补入中文高频词 继续/好的/收到/行/谢谢 等，全角标点区间 `\u3000-\u303F\uFF01-\uFF65`）。
- `session/system.ts` 的 `SystemPrompt.memory` 在检索前短路：寒暄/斜杠命令不检索。
- **重要修正**：原计划"异步预取"**已存在**——`SystemPrompt.memory` 自带按 `(sessionID, query)` 键控的 LRU + TTL 缓存（`memoryCache`），再加预取属冗余，故不实现，避免死复杂度。

### 遗留（未在本轮处理）

- **`services/account/server.test.ts` 为既有 flaky**：随机端口起 HTTP 服务 + fetch 健康检查，全量 331 文件并发下偶发 `The socket connection was closed unexpectedly`/超时；单独跑 16/16 全过。与 P0 改动无关（未触及 `services/account`）。

---

## 八、P1 / P2 落地记录（2026-12-12）

### P1（5 项，全部落地）

| 项 | 提交 | 实现 |
|---|---|---|
| **P1-1 记忆 Provider 抽象** | `e30450ad` | 新建 `src/gyccode/memory/provider.ts`：`MemoryProvider` 接口（`isAvailable` / `systemPromptBlock` / `prefetch` / `onPreCompress` / `onDelegation`）+ `builtinMemoryProvider`（包装 memory-bridge）+ `getMemoryProvider/setMemoryProvider`。`session/system.ts` 的注入改走 `provider.prefetch`（LRU+TTL 缓存保留在宿主）。钩子用「宿主注入 `ExtractFn`」形式，provider 不需要知道 LLM 怎么接。 |
| **P1-2a 沉淀双触发** | `e30450ad` | 抽出 `forkLearningReview(msgs,lastUser,cfg)`；循环顶部「阈值中途达成」立即触发一次，会话退出兜底（`markReviewed` 保证同会话只一次）。 |
| **P1-2b 前台优先取消握手** | 免实现 | **结构性不需要**：`markReviewed()` 保证每个会话最多一次复盘，且 `Effect.forkIn(scope)` 在会话结束自动中断——不存在堆积，无需额外取消。 |
| **P1-2c pinned 后台写保护** | 已存在 | `skill-store.ts` 的 `patch/writeSupportFile/archive/restore/setTrust` 全部过 `isWritable(entry) = origin==="agent" && !entry.pinned`（`usage.ts:229`）；后台复盘走同一 store，自动受保护。 |
| **P1-3 `/review` 独立评审** | `e30450ad` | `/review` 本就 `subtask: true`（独立子代理）；补强 `command/template/review.txt`：新增 **Verified vs. Only Read（MANDATORY）** 章节 + 结构化 verdict（Summary / Defects(file:line+severity+verified?) / Verification performed / Verdict）。 |
| **P1-4 description ≤60** | `876561ed` | `paths.ts` 加 `MAX_SKILL_DESCRIPTION_CHARS=60` + `isValidSkillDescription`；`skill-store.ts` 的 create/patch 硬拒（新 `RejectReason: description-too-long`）；`review-prompt.ts` 加第 5 条硬约束。 |
| **P1-5a on_pre_compress** | `33a7414c` + `e30450ad` | 抽出 `makeMemoryExtractor` 工厂；`captureBeforeCompress` 在三处压缩触发点（`task.type==="compaction"` / overflow / `result==="compact"`）前 fork 抽取，经 `provider.onPreCompress` 落地；冷却期跳过、失败静默。 |
| **P1-5b on_delegation** | `e30450ad` | 子代理完成后调 `provider.onDelegation`；内置实现有 **200 字符门槛**（一句话回执不写），抽取失败静默。 |

### P2（5 项，全部落地）

| 项 | 提交 | 实现 |
|---|---|---|
| **P2-6 curator 备份** | `876561ed` | 新建 `learning/backup.ts`：`backupSkills`（`skills/` → `skills-backups/<ts>/`，默认保留 5 份，`pruneBackups` 清理最旧）；`gyc learning backup` 手动触发；`gyc learning tick` 转换前自动备份。 |
| **P2-7 learning_graph 可视化** | `33a7414c` | 新建 `learning/graph.ts`（`buildLearningGraph` 技能+记忆节点、记忆→技能词面重叠边（≥2 token，去虚词，每记忆最多 3 边）；`formatLearningGraph` 文本渲染）；`gyc learning graph` 命令。 |
| **P2-8 多 profile 隔离** | `33a7414c` | `gyc-home.ts` 加 `gycProfile()` + `gycHome()` 支持 `GYCCODE_PROFILE`（`~/.gyc/profiles/<name>`）；profile 名走白名单正则防路径穿越；未设置时行为零变化；`GYCCODE_MEMORY_HOME` 仍最高优先。 |
| **P2-9 记忆写审批门** | `e30450ad` | 新建 `memory/pending.ts`（待审区 `pending.json`：`stagePending` / `readPending` / `approvePending` / `rejectPending`）；`GYC_MEMORY_WRITE_APPROVAL=1` 时 `memorySink` 先暂存不直达记忆；CLI `gyc memory pending / approve <id> / reject <id>`。默认关闭，行为零影响。 |
| **P2-10 字符预算显示** | `876561ed` | `gyc memory read` 输出 `X chars / 4000 注入预算（Y%）`。 |

### 验证链（P1/P2 全部完成后）
- `bun run typecheck`：**0 错误**
- 全量测试：**2836 pass / 10 skip / 0 fail**（2846 例，较 P0 后新增 36 例）
- `bun run build` 通过；pre-commit 六检全过
- 提交：`876561ed`（P1-4/P2-6/P2-10）→ `33a7414c`（P1-5a/P2-7/P2-8）→ `e30450ad`（P1-1/P1-2a/P1-3/P1-5b/P2-9）
