# gyccode 代码全景图（ATLAS）

> **定位**：远程知识库的「代码 + 资料」单一事实源。覆盖 gyccode 的**模块 → 文件 → 命令 → 工具 → 关键 file:line** 结构化全景，以及全部 `docs/` 资料索引。
> **同步机制**：标注 `<!-- AUTO:*:BEGIN/END -->` 的数据区由 `scripts/gen-atlas.mjs` 自动生成，**勿手改**；每次跑 `bun scripts/gen-atlas.mjs` 即刷新。语义区（架构地图 / 资料索引 / 数据口径）随代码演进手动维护。
> **诚实口径**：本图覆盖到「模块/文件/命令/工具/关键位置」级别，可定位到 `file:line`；**不逐行复述 20 万行源码**（既不现实也无检索价值）。逐行细节以本仓库源码为准，本图负责「导航 + 索引 + 口径」。

---

## 一、代码规模（自动）

<!-- AUTO:STATS:BEGIN -->
| 指标 | 数值 |
|---|---|
| 源码文件（.ts + .tsx，排除 node_modules/dist/gen） | 1843 |
| 源码总行数 | 262,886 |

| 模块 | 文件数 | 行数 |
|---|---|---|
| `src/gyccode/` | 619 | 102,105 |
| `src/tui/` | 335 | 51,263 |
| `src/core/` | 432 | 47,911 |
| `src/cli/` | 110 | 20,666 |
| `src/llm/` | 64 | 10,826 |
| `src/protocol/` | 98 | 9,066 |
| `src/codemode/` | 25 | 6,972 |
| `src/webapp/` | 76 | 6,888 |
| `src/schema/` | 66 | 3,825 |
| `src/effect-drizzle-sqlite/` | 18 | 3,364 |

> 采集时间：2026-12-29 · 口径见「七、数据口径」。
<!-- AUTO:STATS:END -->

## 二、命令全景（自动）

<!-- AUTO:COMMANDS:BEGIN -->
共 **49** 个注册键（含别名，如 `auth`→providers、`plug`→plugin）。

| 命令 | 命令 | 命令 | 命令 |
|---|---|---|---|
| `account` | `acp` | `agent` | `attach` |
| `audit` | `cd` | `clear` | `cli` |
| `cost` | `db` | `debug` | `export` |
| `gateway` | `generate` | `github` | `history` |
| `hooks` | `import` | `learning` | `login` |
| `mcp` | `memory` | `models` | `msg` |
| `obsidian` | `pair` | `plan` | `plug` |
| `pr` | `providers` | `redo` | `remote` |
| `run` | `send` | `serve` | `session` |
| `skills` | `stats` | `task` | `tui` |
| `undo` | `uninstall` | `upgrade` | `usage` |
| `web` | `workflow` | `worktree` | `auth` |
| `plugin` | `` | `` | `` |

> 来源：`src/gyccode/command-registry.ts`（生成物，`bun run scripts/generate-command-registry.ts` 重生）。
<!-- AUTO:COMMANDS:END -->

## 三、工具全景（自动）

<!-- AUTO:TOOLS:BEGIN -->
共 **59** 个工具实现文件（src/gyccode/tool/，非测试）。

| 工具 | 工具 | 工具 | 工具 |
|---|---|---|---|
| `actor` | `apply_patch` | `background` | `bash-background` |
| `brief` | `browser` | `browser-screenshot` | `code-mode` |
| `command` | `config` | `cron` | `describe-image` |
| `edit` | `exposure` | `external-directory` | `file-backup` |
| `find-references` | `git` | `glob` | `grep` |
| `id` | `invalid` | `json-schema` | `lsp` |
| `lsp_gitignore` | `mcp-auth` | `mcp-websearch` | `memory` |
| `notebook` | `peer` | `plan` | `prompt` |
| `question` | `read` | `read-cache` | `read-compaction` |
| `registry` | `sandbox` | `sandbox.linux` | `sandbox.macos` |
| `sandbox.win32` | `schema` | `security` | `shell` |
| `skill` | `sleep` | `summarize` | `swarm` |
| `task` | `task-manage` | `todo` | `tool` |
| `toolsearch` | `truncate` | `truncation-dir` | `webfetch` |
| `websearch` | `worktree` | `write` | `` |

> 工具执行链唯一入口：`src/gyccode/session/tools.ts` 的 `SessionTools.resolve()`。
<!-- AUTO:TOOLS:END -->

## 四、测试规模（自动）

<!-- AUTO:TESTS:BEGIN -->
测试文件共 **367** 个（全仓 *.test.ts(x)，含 webapp）。

| 模块 | 测试文件数 |
|---|---|
| `src/gyccode/` | 183 |
| `src/tui/` | 85 |
| `src/core/` | 65 |
| `src/webapp/` | 16 |
| `src/cli/` | 7 |
| `src/llm/` | 5 |
| `src/protocol/` | 4 |
| `src/effect-drizzle-sqlite/` | 1 |
| `src/schema/` | 1 |

> 测试**例数**以 `bun run test` 实测为准（勿裸跑 `bun test`，bunfig exclude 对自动发现不生效会扫入 webapp 产生假失败）。
<!-- AUTO:TESTS:END -->

---

## 五、架构地图（语义 · 手动维护）

### 5.1 入口与分发链

- `bin/gyc`（CommonJS + Node 启动器，**禁 TS 语法、禁 BOM**）→ `src/gyccode/index.ts` → TUI `src/cli/cmd/tui.ts` + `src/tui/`；worker `src/cli/tui/worker.ts`。
- 命令分发：`src/gyccode/command-registry.ts` 的 `COMMANDS` 注册表（键 → 懒加载 loader），入口按首个参数查键后 `registerCommand` 注册 yargs 命令串。**注册表键必须与 cmd 的 `command` 串一致**。
- 注册表为生成物：`bun run scripts/generate-command-registry.ts` 重生，识别 `src/cli/cmd/` 顶层 `.ts` 与含 `index.ts` 的目录（如 `debug/`）；辅助目录（如 `run/`，无 `index.ts`）不算命令。

### 5.2 服务与运行时

- 应用主 layer：`src/gyccode/effect/app-runtime.ts`（`AppLayer = AppNodeBuilderV1.build(LayerNode.group([...]))`）。
- 服务注册用 `LayerNode.make`（`src/gyccode/service/`、`layer/`、`deps`）。
- Effect 版本锁定 `4.0.0-beta.83`：`Option` 是 `Some | None` 联合，取值用 `Option.getOrThrowWith/getOrElse/match`，**不能直接 `.value`**。

### 5.3 工具执行链（唯一入口）

- `src/gyccode/session/tools.ts` 的 `SessionTools.resolve()`：每个工具 `execute(args, options)` 内有 `plugin.trigger("tool.execute.before/after")` 插桩点。
- 权限闸门：`Tool.Context.ask` → `Permission.Service.ask`；Hook 触发与权限耦合都接在此处。
- 工具实现：`src/gyccode/tool/*.ts`（见「三、工具全景」）。
- SSRF 防护基座：`src/gyccode/security/ssrf.ts`（`isPrivateHost`/`assertPublicHttpUrl`/`assertPublicResolution` 防 DNS rebinding/`redirectLoop` 逐跳复检），`webfetch` 与 `skill/discovery` 共用。
- **工具数口径**：「三、工具全景」的 57 是 `src/gyccode/tool/` 下全部实现文件（含 `registry`/`schema`/`security`/`sandbox.*`/`truncate` 等基础设施）；对标报告/PPT 的「48 工具」指**可注册到会话的工具数**（`SessionTools.resolve()` 实际挂载）。两者口径不同，引用时须注明。

### 5.4 Hook 系统

- `src/gyccode/hook/`：`types.ts`（运行时类型）、`executor.ts`（`ChildProcessSpawner` spawn）、`service.ts`（`Hook.Service` 从 config 读 hooks）。
- config schema：`src/core/v1/config/hook.ts` + `config.ts` 的 `hooks` 字段。
- `Hook.node` 已注册进 `app-runtime.ts` 的 `AppLayer`。

### 5.5 系统提示词

- 主体：`src/gyccode/session/prompt/*.txt`（9 个模型变体 + 4 个 reminder）。
- 共享段 `_core.txt` 经 `compose.ts` 的 `composeVariant` 原位替换 `@@GYCCODE_PROMPT_CORE@@` 标记。
- 字节一致性由 `prompt-baseline.test.ts` + `__baseline__/` 13 个 txt 锁定（改 `_core.txt` 必须同步基线）。

### 5.6 数据层

- `src/core/database/`（drizzle + sqlite）、`src/effect-drizzle-sqlite/`（Effect 适配）、`src/schema/`（表结构）。
- 库加密：`GYCCODE_DB_KEY` → `PRAGMA key` + `cipher_version` 校验（非 SQLCipher 拒绝启动）；等保模式强制。
- 审计：`error_audit` 表哈希链（`prev_hash`/`entry_hash`）+ `gyc audit verify/archive`。

### 5.7 网关（即时通讯）

- `src/gyccode/gateway/`：`adapter.ts`（`GatewayAdapter` 平台无关抽象）、`weixin.ts`（微信 iLink 实现）、`pair.ts`（扫码配对）、`reply.ts`（`Replier` 对话/任务路由）。
- 命令：`gyc pair` / `gyc gateway` / `gyc send`（`src/cli/cmd/{pair,gateway,send}.ts`）。

### 5.8 记忆与自我进化

- 记忆抽取 / 梦境压缩（dream）/ 相关性检索：`src/gyccode/memory/`。
- Obsidian 贯通：`gyc obsidian link/export`（`src/cli/cmd/obsidian.ts`，memory → vault 单向导出）。
- 本地知识库落盘：`~/.gyc/memory/gyc-code/gyccode_memory.md`。

---

## 六、资料索引（语义 · 手动维护）

`docs/` 下全部资料分类（随新增文档更新本索引）：

### 6.1 对标与差距
- `BENCHMARK-2026-12-12.md` —— 34 维度对标 + 9 节审查/特性记录（**最新**，含微信 clawbot）。
- `CC-VERSION-GAP-2026-12-12.md` —— Claude Code v2.1.88→v2.1.346 版本差距。
- `GAP-ANALYSIS-2026-08-16-vs-claude-code.md` / `-08-19-web-vs-dsh.md` / `-08-23-vs-claude-codex.md` / `-12-11-vs-claude-code.md` —— 历次差距分析。
- `GAP-CLOSING-PLAN-2026-12-11.md` —— 差距收敛计划。

### 6.2 架构与协议
- `SELF_IMPROVING_ARCHITECTURE.md` —— 自我进化架构。
- `PROTOCOL-V1-V2-MIGRATION.md` —— 协议迁移。
- `AGENTS-REFERENCES.md` —— AGENTS.md 引用资料。

### 6.3 白皮书与方案
- `DATA-RESIDENCY.md` —— 数据驻留/主权云白皮书。
- `DESKTOP-MVP.md` —— 桌面版 MVP 方案。
- `packaging-decision.md` —— 打包决策。
- `DEPENDENCY-UPGRADE-RUNBOOK.md` —— 依赖升级手册。

### 6.4 审查与评估
- `REVIEW-2026-12-12.md` —— 全仓代码审查（架构/安全/等保/资源，0 高危 + 依赖巡检等 5 项待办）。
- `BUG-REVIEW-2026-08-14-round3.md`、`REALRUN-REVIEW-2026-08-28.md` —— 缺陷/实跑审查。
- `EVALUATION-2026-08-14-opencode2-内存升级评估.md`、`FEASIBILITY-2026-08-14-三项决策评估.md` —— 评估。
- `compose/reports/` —— 全仓审计、性能/成本审计、对标指标等报告（按日期）。

### 6.5 计划与规格
- `ROADMAP-2026-08-12.md` —— 路线图。
- `compose/specs/` —— 设计规格（按日期）。
- `compose/archive/` —— 已完成计划归档（含 `2026-08-25-gateway-weixin.md` 微信网关设计）。

### 6.6 产品文档
- `gyccode产品介绍.pptx` / `.pdf` —— 产品介绍（42 页，含微信 clawbot 特性页）。
- `gyccode操作手册.docx` —— 操作手册（含「十三、Obsidian」「十四、微信 clawbot 网关」）。

### 6.7 工作记录
- `WORKLOG-2026-08-13.md` / `-08-31.md`、`compose/reports/*会话压缩交接*` —— 工作日志。

---

## 七、数据口径（固定 · 勿随意变更）

| 指标 | 口径 |
|---|---|
| 代码行数 | `src/` 下 `.ts` + `.tsx`，排除 `node_modules`/`dist`/`*.gen.ts`；行数 = `split(/\r?\n/).length` |
| 命令数 | `src/gyccode/command-registry.ts` 的 `COMMANDS` 注册键数（含别名） |
| 工具数 | `src/gyccode/tool/` 下非测试 `.ts(x)` 文件数 |
| 测试文件数 | 全仓 `*.test.ts(x)`（含 webapp） |
| 测试例数 | `bun run test` 实测（**勿裸跑 `bun test`**，bunfig exclude 对自动发现不生效会扫入 webapp 产生假失败） |
| 版本 | `package.json` 的 `version` 字段（单一事实源） |

> 历史报告中的「268,337 行 / 1793 文件」等数字为当时口径快照；本图以「七、数据口径」为准，`gen-atlas.mjs` 每次重算。
