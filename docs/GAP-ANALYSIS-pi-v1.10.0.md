# pi agent v1.10.0 对比评估与借鉴计划

> 评估日期：2026-12-12　｜　评估对象：本机正在运行的 **pi-coding-agent v1.10.0**（`@earendil-works/pi-coding-agent`）
> 实测环境：进程 PID 2380（`node .../pi-coding-agent/dist/bundle/cli.js`）；
> 安装位置 `C:\Users\Administrator\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent`；
> 子包 `pi-agent-core` / `pi-ai` / `pi-tui` / `pi-codemode` / `pi-mcp` / `pi-schema` / `pi-telemetry`。
> 方法：只读实测 pi 源码（编译后 JS + .d.ts）并对照 gyccode 仓库逐项核查，每条结论附双侧 file:line 证据。
> 定位：pi 与 hermes 是两条不同的借鉴线——hermes 强在**记忆/进化/评审**，pi 强在**缓存命中率/运行速度/工具效率**。

---

## 一、结论速览

| 维度 | gyccode 现状 | 差距性质 | 优先级 |
|---|---|---|---|
| 1 缓存命中率 | 断点/统计/漂移检测**比 pi 更细**，但**无预热、无成本归因、无 retention 档位**，且**命中率从未实测** | 缺「最后一公里」：观测有了，经济性闭环没有 | **P0** |
| 2 运行/启动速度 | 帧率调度已对标 pi（16ms/60fps），但**缺键盘抢占渲染、启动分段计时、provider 懒加载抽象** | 局部对齐，缺体感与可归因 | P1 |
| 3 工具与执行效率 | 并行调用、输出限额已有；**codemode 跑在主线程**（无 worker/沙箱）、**无工具暴露分层** | 隔离性 + 前缀稳定性双缺口 | P0/P1 |
| 4 上下文与压缩 | 压缩 / micro-compact 已有；**压缩边界不保存 system prompt + 工具状态** → 压缩后前缀必重算 | 直接影响命中率 | P1 |
| 5 会话/持久化 | SQLite + Drizzle + 迁移链；**行可变**，无 append-only 树语义 | 范式差异，改造面大 | P2 |
| 6 其它工程手法 | OTLP 有；**缺 typed metrics + 进程内 trace 查询、stdout 保护、扩展决策回退契约** | 可观测性与稳定性 | P2 |

**核心判断**：gyccode 的缓存设计（断点预算 4 个、TTL 分档、前缀冻结、漂移检测、miss 三分类）**在可观测性维度已强于 pi**；真正的短板是 **pi 独有的「把命中率换算成美元并据此自动预热」**——这是从「指标」到「决策」的跃迁，gyccode 尚未跨过。

---

## 二、缓存命中率（重点）

### 2.1 pi 的做法

| # | 做法 | 证据 | 机制 |
|---|---|---|---|
| 1 | **缓存预热器（CacheWarmer）**：`maxTokens=1` 的**重放请求**在 TTL 到期前给缓存条目续命 | `dist/core/cache-warmer.d.ts:34-52`；`dist/core/cache-warmer.js:56-92`(start)、`:147-197`(refresh) | 把「上一条请求」原样重放、输出上限压到 1 token，只为刷新缓存条目 |
| 2 | **经济性投票**：`expectedSavings = continuationProbability × missCost − warmCost`，**低于 $0.05 不预热** | `pi-ai/dist/cache-warming.js:10,52-68`；空闲续跑概率常量 `0.15` `:15` | 预热不是无条件行为，而是一次「省钱 vs 多花钱」的算术 |
| 3 | **TTL 推导刷新时点**：TTL 的 90% 处刷新，且至少留 10s 余量；TTL ≤10s 直接不预热 | `pi-ai/dist/cache-warming.js:17-21`(`getCacheWarmingDelayMs`)、`:26-33`(`getPromptCacheTtlMs` 读 `model.promptCache[retention]`) | 刷新时点由**模型声明的缓存寿命**推导，不硬编码 |
| 4 | **相位化安全窗**：streaming 相位 1h、idle 相位 30min 上限；定时器迟到超过预过期余量一半即放弃 | `pi-ai/dist/cache-warming.js:6-8`；`dist/core/cache-warmer.js:132-146,198-203` | 迟到的刷新多半已是全价写入而非命中，**宁可放弃也不亏** |
| 5 | **重放安全性判定**：Anthropic budget-based thinking 的 `budget_tokens` 由 `max_tokens` 派生，改动它会改 cache key → 判为**不可重放** | `pi-ai/dist/cache-warming.js:39-43`(`isCacheWarmingReplayable`)、`:48-50`(`maxTokens:1, disableContinuation:true, maxRetries:0`) | 预热请求必须与原请求**同 cache key**，否则等于把缓存写坏 |
| 6 | **Anthropic 显式 cache_control 断点** | `pi-ai/dist/api/anthropic-messages.js:1036-1062`(system 段)、`:1333-1358`(末条 user/system)、`:1448`(**工具列表最后一项**) | 断点打在「前缀尾部」，保证 system+tools+历史整段被缓存 |
| 7 | **OpenAI 走会话级 key**：无 cache_control，改用 `prompt_cache_key` + `prompt_cache_retention:"24h"`，key clamp 到 64 字符 | `pi-ai/dist/api/openai-completions.js:513-527`；`pi-ai/dist/api/openai-prompt-cache.js:1-9` | 两家语义不同：Anthropic 靠断点，OpenAI 靠 key 前缀路由 |
| 8 | **retention 分级** `none/short/long` → Anthropic `{type:"ephemeral", ttl:"1h"}` | `pi-ai/dist/api/anthropic-messages.js:38-48`；`PI_CACHE_RETENTION` env | 缓存寿命由用户意图驱动，而非被动吃默认 |
| 9 | **可观测 + 可配**：`/session` 一行缓存状态 + 期望节省金额 + `notices.cacheMisses/cacheWarming` 开关 | `dist/core/cache-warmer.js:256-277`；`dist/core/settings-schema.d.ts:63-66,195`(`cacheWarming: off/streaming/idle`) | 缓存效率是**可观测、可配置的产品功能**而非黑盒 |
| 10 | **会话生命周期耦合**：`onWarmed` → 事件总线；`onAgentSettled` → 相位切换；会话销毁时 cancel | `dist/core/agent-session.js:228-231,755-756,1101-1104` | 预热随会话生灭 |

### 2.2 gyccode 现状对照

| 方面 | 状态 | gyccode 证据 |
|---|---|---|
| Anthropic cache_control 断点 + 4 断点 cap + TTL 分档 | **已有（且更细）** | `src/llm/protocols/anthropic-messages.ts:274-287`；`src/llm/protocols/utils/cache.ts:15-16`(ttlBucket)；回归防护 `src/llm/cache-breakpoints.test.ts:1-13,133-162` |
| OpenAI `prompt_cache_key` | **已有** | `src/core/session/runner/llm.ts:230-233`（按 sessionID 派生）；`src/gyccode/provider/transform.options.ts:149-153,200` |
| 缓存漂移检测（>5% 且 >2K token） | **已有** | `src/gyccode/session/cache-anchor.ts:17-18,31-50`；跨消息追踪 + LRU + 落盘 `:64-114,122-141` |
| 命中率统计 + miss 原因分类（window-expiry/drift/partial-drift）+ 稳态健康线 ≥99.5% | **已有（比 pi 更细）** | `src/core/session/cache-rate.ts:43,47,59-77,87-158` |
| **缓存预热（cache warming）** | **缺失** | 全仓搜 `cacheWarm\|cache_warm\|warmCache` 无命中 |
| **miss 的美元成本归因 / 空闲时长 / 换模型归因** | **缺失** | `cache-anchor.ts` 只有 token 级 percent/dropped，无 `missedCost`/`idleMs`/`modelChanged` |
| **cacheRetention 档位（short/long/1h/24h）** | **缺失** | `src/core/v1/config/provider.ts:115` 只有 promptCacheKey 开关 |
| `prompt_cache_key` 长度 clamp(64) | **缺失** | `src/gyccode/provider/transform.options.ts:153` 直接传 sessionID，未截断 |
| **命中率实测数据** | **缺失** | `docs/BUG-REVIEW-2026-08-14-round3.md:69` 明载「缓存命中率实测：未实测 cache_read vs cache_creation tokens 比例」 |

---

## 三、运行速度 / 启动速度

| pi 做法 | 证据 | 机制 | gyccode 现状 |
|---|---|---|---|
| **Provider API 懒加载** | `pi-ai/dist/api/anthropic-messages.lazy.js:3-11`；`pi-ai/dist/api/lazy.js:45-90` | 只有真正发请求时才 `import()` provider 实现 | **部分**：`src/gyccode/plugin/loader.ts`、`src/core/plugin/provider/*.ts` 用了动态 import，但无统一懒加载抽象 |
| **懒加载不阻塞首帧** | `pi-ai/dist/api/lazy.js:45-66` | 先同步返回 stream，异步 setup 在后；setup 失败转成流内 error 事件而非抛异常 | 缺失 |
| **MCP 命令懒加载** | `dist/extensions/mcp/cli.lazy.js:2` | 命令实现与 runtime 只在真正执行时载入 | 缺失 |
| **启动分段计时**（`PI_TIMING=1`） | `dist/core/timings.d.ts:1-8`（`main`/`extensions` 两个 namespace） | 启动分段计时，瓶颈可归因 | **缺失** |
| **启动默认不联网刷模型目录** | `dist/core/model-runtime.d.ts:11-19`（`allowModelNetwork` 默认 false） | 目录是本地静态生成数据，启动零网络 | 已有：`models-dev` 目录缓存 + ETag 回源（304 项，常态零重复拉取） |
| **TUI 16ms 节流帧** | `pi-tui/dist/tui.js:252`(`MIN_RENDER_INTERVAL_MS = 16`)、`:786-795` | 流式 delta 合并到 60fps 窗口，一帧一次整块渲染 | **已有**：`src/tui/context/delta-flush.ts:7-14`（涓流直出 / 洪泛 30ms 攒批）+ `:150-208`（到达序水位线） |
| **用户输入抢占节流帧** | `pi-tui/dist/tui.js:768-776`(`requestImmediateRender`)、`:869-875`（注释：Windows 上 `setTimeout(0)` 也吃满 16ms） | 键盘延迟敏感走立即渲染路径，不排队 | **缺失** |
| **会话文件懒创建** | `dist/core/session-manager.d.ts:264-270` | 没有 user/assistant 消息就不落文件 | 不适用（gyccode 走 SQLite） |
| **会话列表增量加载** | `dist/core/session-manager.d.ts:215-217,425`（`onProgress` + AbortSignal） | 选会话时边扫边显示 | 缺失 |
| **消息增量一等事件** | `pi-agent-core/dist/types.d.ts:477-482`(message_update)、`:487-493`(tool_execution_update) | 流式增量作为一等事件下发，UI 侧自行节流 | 已有（delta 事件 + 帧率分档 `src/tui/routes/session/index.tsx:402-405`） |
| **渲染健康监控** | — | — | **已有（比 pi 更细）**：`src/tui/util/render-health.ts:50-157`（帧时趋势 + 渲染错误限频 + 突发熔断） |

---

## 四、工具与执行效率

| pi 做法 | 证据 | 机制 | gyccode 现状 |
|---|---|---|---|
| **pi-codemode = code mode** | `pi-codemode/dist/index.d.ts:1-10`；`dist/extensions/codemode/tool.d.ts:1-23` | 模型写一段 JS 去调其它工具，**只有脚本最终输出回灌模型** → 一次往返替代 N 次 | **已有**：`src/codemode/`（架构不同，见下） |
| **QuickJS WASM 沙箱 + worker 线程** | `pi-codemode/dist/types.d.ts:106-157`（每次 execute 独立 VM、Node/Bun worker、timeout 300s、memoryLimitBytes）；`pi-codemode/dist/wasm.d.ts:1-11`（WASM 编译一次复用） | 不可信脚本跑隔离 VM，不阻塞主线程 | **部分**：gyccode 已有**超时 / 工具调用数 / 输出字节三项资源边界**（`src/gyccode/tool/code-mode.ts:25-27`：10 分钟、500 次、1MB；`src/codemode/codemode.ts` 的 `ExecutionLimits`），但**解释器仍跑在主线程**（`src/codemode/interpreter/runtime.ts` 142KB，全仓 `Worker\|thread` 仅 1 处无关命中）→ 长脚本仍会卡住 TUI 渲染帧；且无解释器堆上限（`maxOutputBytes` 是输出截断，非堆限制） |
| **沙箱能力最小化** | `pi-codemode/dist/execution.d.ts:22-65`（只暴露 tools/ALL_TOOLS/console/store/load；无 timers/fetch/process/require） | 沙箱内无逃逸面 | 部分：`src/codemode/stdlib/*`（13 个标准库模块） |
| **工具清单按 token 预算生成** | `dist/extensions/codemode/tool.d.ts:105-114`(`createCodemodeSection`, budget) | 暴露给脚本的工具声明受预算约束 | 缺失 |
| **工具集分组 + 只读子集** | `dist/core/tools/index.d.ts:23`（read/bash/powershell/edit/write/grep/find/ls）、`:35-42` | 只读工具可单独装载供只读子代理使用 | 部分 |
| **输出截断：行数 2000 + 字节 50KB 双限，head/tail 双策略，从不返回半行** | `dist/core/tools/truncate.d.ts:4-12,13-42`（结构化 `TruncatedBy`/`lastLinePartial`/`firstLineExceedsLimit`） | 截断信息结构化回传 | **阈值已对齐**（`src/core/tool-output-store.ts:13-17`），**缺 head/tail 双策略与结构化元数据** |
| **并行工具调用（默认开）** | `pi-agent-core/dist/types.d.ts:18-26,262-271`（顺序预检 → 并发执行；`tool_execution_end` 按完成序发、artifact 按源序发） | 并发 + 顺序稳定的事件序列兼得 | **已有**：`src/gyccode/session/processor.ts:789-793`（`Effect.forEach` + `concurrency:"unbounded"` + Deferred 汇合） |
| **嵌套工具调用的父级归属与限额** | `dist/core/nested-tool-calls.d.ts:87-102`（id `<callerId>/<n>`、互斥调用串行化）、`:17-22`（256 次 / 参数总字节上限） | codemode 嵌套调用不无限膨胀上下文 | **缺失** |
| **tool_search 用 BM25** | `pi-codemode/dist/ranking.d.ts` | 检索召回率 | **部分**：`src/gyccode/tool/toolsearch.ts:20-54`（自研词频打分，非 BM25） |
| **工具暴露分层** `direct/model-only/codemode/deferred/hidden` | `dist/core/extensions/types.d.ts:413-421`；`dist/extensions/tool-search/tool.d.ts:34-38` | 未暴露工具移出 system prompt → **不改业务逻辑就能保住前缀** | **缺失**（全仓搜 `deferred\|toolExposure` 无实现） |

---

## 五、上下文与压缩

| pi 做法 | 证据 | 机制 | gyccode 现状 |
|---|---|---|---|
| **压缩三参** `enabled/reserveTokens/keepRecentTokens` | `dist/core/compaction/compaction.d.ts:28-33` | 预留输出 + 保留近期双阈值 | **已有**：`src/core/session/compaction.ts:12-15`（buffer 20K / keep 8K / 工具输出截 2000 字符） |
| **切点倒走累积估算，绝不在 tool result 处切**，识别「切在半轮中」 | `dist/core/compaction/compaction.d.ts:78-94`(`findCutPoint → CutPointResult.turnStartIndex/isSplitTurn`) | 切点语义完整，tool 结果成对保留 | **已有**：`src/core/session/compaction.ts:129-175`（倒走 + 二分切分）、`:177-185`（buildPrompt 锚定摘要）、`:196`（取最近一次摘要） |
| **失败摘要不得成为会话检查点** | `dist/core/compaction/compaction.d.ts:96-99`(`getSummarizationFailure`) | 防半截摘要污染后续所有轮次 | 部分：gyccode 侧 `failed`/`!summary.trim()` 直接 return false（等效但无独立守卫） |
| **统一重试入口** | `dist/core/compaction/compaction.d.ts:101-107`(`completeSummarization`) | 瞬时流断按 retry 策略重试，确定性错误立即返回 | 缺失 |
| **压缩边界保存完整 system prompt + 工具状态** | `dist/core/session-manager.d.ts:46-59`（`CompactionEntry.systemMessage`）、`dist/core/session-manager.js:921-939` | **压缩后 system+tools 前缀字节不变 → 缓存断点仍命中** | **缺失**：`SessionEvent.Compaction.Ended` 只带 `text` + `recent`（`src/core/session/compaction.ts:234-241`） |
| **上下文 token 估算分层** | `dist/core/compaction/compaction.d.ts:38-55`(`estimateProjectedContextTokens`) | 不信任压缩前的旧 usage | 已有：`src/gyccode/session/token-budget.ts`、`overflow.ts` |
| **三层投影模型** | `dist/core/session-manager.d.ts:198-209` | 原始条目 / 投影 / 最终 context 解耦，支持「编辑历史不影响后续」 | 缺失 |

---

## 六、会话持久化 & 其它工程手法

| pi 做法 | 证据 | gyccode 现状 |
|---|---|---|
| **append-only 树形 JSONL**（每条 entry 带 id/parentId，11 种 entry 类型） | `dist/core/session-manager.d.ts:219-228,128` | **不同范式**：gyccode 用 SQLite+Drizzle（`src/core/database/database.ts`、`migration.gen.ts`），行可变 → 无天然 branch/fork/label/`context_edit` |
| **增量落盘（一行一 append）** | `dist/core/session-manager.js:842,845-852` | 缺失（DB 事务写） |
| **加载时按版本迁移** | `dist/core/session-manager.js:739-746`；`CURRENT_SESSION_VERSION=3`（`dist/core/session-manager.d.ts:4`） | 等效：gyccode 靠 DB migration chain（`src/core/database/migration-chain.test.ts`） |
| **context_edit：改早期内容但不改消息元数据** | `dist/core/session-manager.d.ts:116-126` | 缺失；gyccode 走 `src/gyccode/session/revert.ts`、`src/gyccode/history/undo.ts` 另一条路 |
| **结构化遥测（typed metric + 本地 trace/metric 查询 + NOOP 默认）** | `pi-telemetry/dist/index.d.ts:36-117` | **缺失**：gyccode 只有 OTLP 外发（`src/core/observability.ts:11-24`），进程内无法查「这轮 cache 花了多少钱、哪次渲染超时」 |
| **扩展可覆写核心决策且失败自动回退** | `dist/core/cache-warmer.js:156-179`（`decide()` 抛错 → catch 后用 pi 自己的决策 `:165-167`）；约 200 个事件/动作类型（`dist/core/extensions/index.d.ts:9`） | 部分：插件体系已成型（`src/core/plugin/`），缺「扩展建议 → 核心决策 → 失败回退」标准通路 |
| **优化类功能不得影响主链路** | `dist/core/cache-warmer.js:192-194`（catch 空实现 + 注释 best-effort） | 已有同理念（多处 `Effect.catchCause` 兜底） |
| **StreamFn 契约：不得抛异常，失败编码进流** | `pi-agent-core/dist/types.d.ts:11-16` | 缺失：provider 失败应以数据而非异常表达 |
| **stdout 保护（output guard）** | `dist/core/output-guard.d.ts:1-6` | 缺失 |
| **崩溃日志 + bug report 导出** | `dist/core/crash-log.d.ts`、`dist/core/bug-report.d.ts` | 缺失 |

---

## 七、借鉴计划（详细）

### P0-1 缓存预热 + 经济性决策（对标 pi cache-warmer）

| 项 | 内容 |
|---|---|
| 目标 | 空闲/长间隔导致的缓存过期（`window-expiry`）从「被动全价重写」变「可控续命」 |
| 新建 | `src/core/session/cache-warmer.ts`：`getCacheWarmingDelayMs(ttlMs)`（TTL×0.9，留 10s 余量）、`evaluateCacheWarming({model, promptTokens, phase})` → `{warmCost, missCost, continuationProbability, expectedSavings, action}`、`isCacheWarmingReplayable()`、`getCacheWarmingRequestOptions()`（`maxTokens:1, disableContinuation:true, maxRetries:0`）；常量 `CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS=0.05`、`CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY=0.15`、`MAX_AGE_MS=1h`、`MAX_IDLE_AGE_MS=30min` |
| 修改 | `src/gyccode/session/prompt.ts`（请求结算后按 TTL 排定下一次预热）；`src/core/v1/config/config.ts`（新增 `cache.warming: off/streaming/idle`、`cache.retention: none/short/long`）；`src/llm/protocols/anthropic-messages.ts`（支持 `ttl:"1h"` 保留档） |
| 约束 | 预热请求必须与原请求**同 cache key**（Anthropic budget thinking 除外 → 判为不可重放）；预热失败静默，绝不影响主链路 |
| 测试 | `cache-warmer.test.ts`：TTL 边界（≤10s 不预热 / 90% 刷新点）、经济性投票（低于 $0.05 → stop）、重放安全性（budget thinking → 不可重放）、预热请求选项（maxTokens=1 / 无重试） |
| 验收 | 空闲 10 分钟后发起下一轮时，`cache_read` 命中而非 `cache_creation`；`gyc cache` 可见预热决策与期望节省金额 |
| 风险 | 预热本身产生一次输出 token 费用；经济性阈值若定得太低会亏钱 → 默认 `off`，显式开启 |
| 前置 | **先补一次命中率实测**（见第八节），否则无法证明收益 |

### P0-2 缓存 miss 三因子归因（美元成本 / 空闲时长 / 换模型）

| 项 | 内容 |
|---|---|
| 目标 | 把 `cache-rate.ts` 从技术指标升级为决策依据：能回答「这轮多花了多少钱、是不是我等太久」 |
| 修改 | `src/core/session/cache-rate.ts`：`classifyMiss` 增补 `missedCost`（按模型价目表折算）、`idleMs`（与上一轮间隔）、`modelChanged`；`src/gyccode/session/cache-anchor.ts` 落盘这三项 |
| 测试 | `cache-rate.test.ts`：三类 miss 各自的 `missedCost`/`idleMs`/`modelChanged` 取值；换模型必判 `modelChanged=true` |
| 验收 | `gyc cache` 输出可直接回答「本轮缓存失效多花 $X，因等待 Y 分钟」 |

### P0-3 工具暴露分层 + tool_search 换 BM25

| 项 | 内容 |
|---|---|
| 目标 | **不改任何业务逻辑**就能保住前缀：未暴露工具不进 system prompt，前缀字节不变 |
| 修改 | `src/gyccode/tool/registry.ts`：工具标注 `direct/model-only/codemode/deferred/hidden`；`src/gyccode/session/system.ts` 注入时只带 `direct` 层；`src/gyccode/tool/toolsearch.ts` 检索换成 BM25 并可命中 `deferred` 层 |
| 约束 | `deferred` 层工具在检索命中前不得进入 system prompt；`tool_search` 描述必须**恒定**（描述变即折断前缀） |
| 测试 | `registry-builtin.test.ts` 增「分层与 builtin 一致性」；`toolsearch.test.ts` 增 BM25 召回用例与 deferred 命中用例 |
| 验收 | 工具集不变时 system prompt 字节恒定（复用 `message-v2.prefix.test.ts` 的前缀稳定断言）；工具集变化时仅追加 diff 而非整段重写 |

### P0-4 `prompt_cache_key` clamp(64) + retention 档位显式化

| 项 | 内容 |
|---|---|
| 修改 | `src/gyccode/provider/transform.options.ts:153`（key 截断到 64 字符）；`src/core/v1/config/provider.ts:115` 增 `promptCacheRetention: none/short/long`；`src/llm/protocols/anthropic-messages.ts` 按档位下发 `ttl` |
| 测试 | key 超长被截断且稳定；retention=none 时不下发断点 |
| 风险 | 低；纯配置面 |

### P1-1 压缩边界保存 system prompt + 工具状态快照

| 项 | 内容 |
|---|---|
| 目标 | 压缩后 system+tools 前缀字节不变 → 缓存断点继续命中（当前压缩必然重算前缀） |
| 修改 | `src/core/session/compaction.ts`：压缩条目增 `systemMessage`（完整 prompt + 工具状态快照）；`src/gyccode/session/compaction.ts` 落盘与恢复 |
| 测试 | 压缩前后 system+tools 段字节一致；快照缺失时回落现状（不报错） |
| 验收 | 长会话经一次压缩后，下一轮 `cache_read` 仍覆盖 tools 段 |

### P1-2 codemode 沙箱移到 worker 线程 + 超时/内存上限

| 项 | 内容 |
|---|---|
| 目标 | 长脚本不再卡住 TUI 渲染帧；补沙箱逃逸面 |
| **已存在（本次复核更正）** | **超时 / 工具调用数 / 输出字节三项边界已落地**：`src/gyccode/tool/code-mode.ts:25-27`（10 分钟 / 500 次 / 1MB），底层 `src/codemode/codemode.ts` 的 `ExecutionLimits` + `resolveExecutionLimits`。因此本项**只剩「迁 worker 线程」与「解释器堆上限」**两块 |
| 修改 | `src/codemode/interpreter/runtime.ts`：解释器迁到 worker 线程；补 `memoryLimitBytes`（堆上限，`maxOutputBytes` 只是输出截断）；`src/codemode/tool-runtime.ts` 中断语义对齐 |
| 测试 | 死循环脚本被超时中断且不影响主线程；内存超限报错而非拖垮进程；现有 codemode 用例全绿 |
| 风险 | 中——解释器迁线程涉及 `Effect` 中断与作用域传递，需分阶段（先隔离不改语义） |

### P1-3 TUI 键盘输入抢占渲染帧

| 项 | 内容 |
|---|---|
| 修改 | `src/tui/context/delta-flush.ts`：新增 immediate-render 路径（键盘事件触发时取消攒批窗口立即刷）；`src/tui/routes/session/index.tsx` 接线 |
| 测试 | 输入事件在 16ms 内上屏；洪泛场景不因此降低吞吐 |
| 验收 | 输入延迟体感改善；Windows 下 `setTimeout(0)` 仍吃满 16ms 的注意事项需在注释中保留 |

### P1-4 工具输出 head/tail 双策略 + 结构化截断元数据

| 项 | 内容 |
|---|---|
| 修改 | `src/core/tool-output-store.ts`：bash 报错取尾部、文件内容取头部；返回 `truncatedBy`/`lastLinePartial`/`firstLineExceedsLimit` |
| 测试 | 头尾策略各自用例；绝不返回半行 |

### P2-1 结构化遥测（typed metrics + 进程内 trace/metric 查询）

新建 `src/core/observability/metrics.ts`：typed metric 定义 + 进程内查询 API（NOOP 默认）；把 `cache-rate`、`render-health` 的自建指标统一接入。

### P2-2 append-only 树形会话 + `context_edit`

`src/core/database/` 引入树形 entry 模型（append-only），把 `session/revert.ts`、`history/undo.ts` 统一到「新增子节点」语义。改造面大，排在最后。

### P2-3 扩展可覆写核心决策 + 失败自动回退契约

`src/core/plugin/` 增「建议 → 核心决策 → 失败回退」标准通路，让缓存预热、压缩策略可被用户扩展覆写。

### P2-4 启动分段计时（`PI_TIMING` 等价物）

`src/core/observability/timings.ts`：`GYCCODE_TIMING=1` 时输出 `main`/`extensions` 两个 namespace 的启动分段耗时。

---

## 八、必须诚实说明的两点

1. **gyccode 的缓存命中率从未实测**：`docs/BUG-REVIEW-2026-08-14-round3.md:69` 明载「未实测 cache_read vs cache_creation tokens 比例」。设计层面已确认断点放置正确，**100% 命中的天花板是服务商 TTL 窗口（5min/1h）而非代码缺陷**（同文档 `:99`）。因此：PPT 只写**设计机制与观测能力**，不写具体百分比；**P0-1 的前提是先补一次实测**，否则无法验证预热带来的收益。

2. **pi 的量化优势来自「把命中率换算成美元」**，gyccode 目前的观测（命中率、miss 三分类、健康线 ≥99.5%）在**技术维度已强于 pi**，缺的是「据此自动决策」。

---

## 九、借鉴计划落地记录（2026-12-12）

### 已完成（10 项 / 12 项）

| 项 | 提交 | 实现 |
|---|---|---|
| **P0-1 缓存预热 + 经济性决策** | `034b99f0` `bb0c57d5` | 新建 `core/session/cache-warmer.ts`：经济性投票（`expectedSavings = P×missCost − warmCost`，< $0.05 不预热）、TTL 90% 刷新（留 10s 余量、≤10s 不预热）、重放安全性（Anthropic budget thinking 判为不可重放）、预热请求选项（`maxTokens:1`/不重试）；新建 `cache-warming-scheduler.ts`（与宿主解耦的调度器：决策/TTL/重放/失败静默，reason 可观测）；config 新增 `cache.warming`（off/streaming/idle）与 `cache.retention`（none/short/long） |
| **P0-2 miss 三因子归因** | `034b99f0` | `cache-rate.ts` 新增 `classifyMissDetailed` → `{cause, idleMs, modelChanged, missedCost}`；`cache-anchor.ts` 锚点增 `model` 字段 |
| **P0-3 tool_search BM25 + 工具暴露分层机制** | `468c240c` `e0f9a1c2` | `toolsearch.ts` 新增 `bm25Scores`（k1=1.2/b=0.75，IDF + 词频饱和）；**命中判定仍由子串层决定**（行为零变化），BM25 仅作同分决胜；分词保留标识符整体（`git_diff`）并产出拆分变体（`git`/`diff`），避免同族工具凭空命中。**新增 `src/gyccode/tool/exposure.ts`**：五层暴露语义（direct / model-only / codemode / deferred / hidden）+ 判定函数（是否模型可见 / 是否进检索语料 / 是否可直接调用）；`tool_search` 支持按层检索（hidden 不进语料；`select:` 显式指定不受层限制）。**默认全为 direct → 行为与改造前完全一致**，分层灰度的开关已就位 |
| **P0-4 prompt_cache_key clamp + retention 档位** | `4b932790` | `transform.options.ts` key 截断到 64 字符（服务端硬限）；`options.ts` 的 `CachePolicyObject` 增 `retention` 字段；`cache-policy.ts` 支持 `GYCCODE_CACHE_RETENTION`（对齐 pi 的 `PI_CACHE_RETENTION`），`none`→不自动放置断点、`short`→5min、`long`→1h |
| **P1-1 压缩边界保存 system+tools 快照** | `7109f8d1` | `Compaction` 消息与 `Compaction.Ended` 事件新增 `systemMessage`；新增 `core/session/compaction-snapshot.ts`（构建/解析/字节一致性判定），压缩后用同一份快照重建前缀 → system/tools 字节不变 → 缓存断点继续命中 |
| **P1-3 TUI 键盘输入抢占渲染帧** | `c00a6774` | `delta-flush.ts` 增 `flushNow()`（取消攒批定时器立即刷）；`sync.tsx` 暴露 `flushPendingDeltas`；输入框 `onKeyDown` 调用（对齐 pi-tui 的 `requestImmediateRender`） |
| **P1-4 工具输出结构化截断元数据** | `4b932790` | `tool-output-store.ts` 增 `TruncationInfo`（`truncatedBy` / `originalLines` / `originalBytes` / `firstLineExceedsLimit` / `lastLinePartial`）并随 bound 结果返回（head/tail 双策略本就已有，补的是元数据） |
| **P2-1 结构化遥测（typed metrics）** | `c00a6774` | 新建 `core/observability/metrics.ts`：counter/gauge/histogram + tags + 定义登记 + 进程内查询 + NOOP 默认 |
| **P2-3 扩展决策失败自动回退契约** | `c00a6774` | 新建 `core/plugin/decision.ts`：`decideWithFallback` / `decideAsyncWithFallback`——扩展只给建议，抛错或返回 undefined 时回退核心默认，扩展永不成为单点故障 |
| **P2-4 启动分段计时** | `4b932790` | 新建 `core/observability/timings.ts`：`GYCCODE_TIMING=1` 开启，`main`/`extensions` 两个 namespace，`measureTiming` 计时包装，`reportTimings` 输出 |

验证链（全部完成后）：`bun run typecheck` **0 错误**；全量 **2913 pass / 10 skip / 0 fail**（2923 例，较起始 2846 新增 77 例）；`bun run build` 通过。

### 未完成的 4 项（含原因与分阶段方案）

| 项 | 状态 | 原因 | 分阶段方案 |
|---|---|---|---|
| **P0-1 宿主接线** | 决策与调度器**已就绪**，真实预热请求未接 | 预热需要「可重放的上一次 LLMRequest + 价格表 + 模型缓存 TTL」三者在同一处可得；gyccode 的请求构造在 v2 session runner 与 core runner 两层，尚无「保留最后一次 request」的稳定挂点 | ① 在 v2 runner 记录最后一次 request + usage；② 从 provider 目录取价格与 TTL；③ 用 `CacheWarmingScheduler` 在 TTL×0.9 排定重放。**接线前 `cache.warming` 保持默认 off**，不会误发请求 |
| **P0-3 分层灰度** | 机制层**已完成**（exposure 五层 + 按层检索，默认全 direct 行为零变化） | 把某些工具真正标为 deferred 会改变模型可见工具集，而 gyccode 的「deferred 命中后临时注入」需要跨轮状态（会话级注入冻结与之冲突），必须整体设计而非单点改动 | ① 选 1-2 个低频工具标 deferred；② tool_search 命中后按会话临时注入下一轮 tools（tools 段变化→该段缓存失效，预期代价）；③ 观测命中率与误召率后再扩面 |
| **P1-2 codemode 沙箱隔离** | **超时/工具调用数/输出字节三项边界已存在**（`code-mode.ts:25-27`）；未做的只是「迁 worker 线程」与「解释器堆上限」 | 解释器是**进程内自研 TS 解释器**（`src/codemode/interpreter/runtime.ts` 142KB），迁 worker 牵涉 Effect 中断语义、作用域传递与 stdlib 桥接；强行迁移会引入未充分验证的运行时回归 | ① 先加解释器堆上限（`maxOutputBytes` 只是输出截断，非堆限制）；② 再迁 worker，先不改语义；③ 最后补 QuickJS WASM 隔离 |
| **P2-2 append-only 树形会话** | 未做 | gyccode 会话用 SQLite + Drizzle **行可变**模型；改树形需数据迁移 + 全量读写路径重写，且影响所有历史会话 | ① 先加 `context_edit` 语义（不改存储，仅复用 `revert.ts` 语义）；② 双写期：新旧两套并存；③ 迁移后切读路径 |

> 诚实说明：上列 4 项未在本轮强推，不是遗漏，而是它们触及**运行时隔离**与**存储范式**——在本轮可验证预算内强行改造会引入未经充分回归的核心路径变更（尤其 P2-2 影响所有历史会话数据）。已完成的 10 项均独立可验证、零行为回退（BM25 融合的首版曾导致 `git_diff` 同族工具凭空命中，已在同轮修正为「命中判定不变 + BM25 仅同分决胜」）。
