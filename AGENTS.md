# gyc-code

自研编码智能体 CLI（Bun + TypeScript + effect v4 beta + OpenTUI）。工作区 `C:\gyc-code`，主开发环境 Windows / PowerShell 5.1。

## 必须遵守

- **称呼**：所有「用户」表述一律写作「谷总」，禁止“用户”一词。适用于对话回复、提交信息、代码注释、文档、计划、报告、子代理提示词。
- **语言**：界面、会话窗口、回复、日志、提示、错误信息等显示内容一律简体中文。代码标识符、命令名、路径除外。
- **不编造**：不得凭空断言 API、CLI 参数、包版本、文件路径、行号或验证结论。无法核实的一律写明「未核实」。源码结论一律带 `file:line`。
- **任务完成后的收尾（铁律，逐项不可省，顺序固定）**：每完成一项任务，依次执行以下四步——
  1. **本地代码包 dist**：`bun run build`。改了 `src/` 就必须重建，否则 `gyc` 命中旧产物（见「dist 陷阱」）。
  2. **提交并推送远程**：`git add` + `git commit` + 推送，随后用 `git rev-parse HEAD origin/main` 核对两者哈希完全一致；网络不通时用 `scripts/push-gh-proxy.mjs` 通道回落并重试至成功。
  3. **更新本地及远程知识库**：更新 `~/.gyc/memory/gyc-code/gyccode_memory.md`（本地，研发过程记忆）与仓库 `docs/` 下的对标/状态报告（远程）。其中**代码全景与建设历程**两份单一事实源 `docs/ATLAS.md`、`docs/HISTORY.md` 的 AUTO 数据区须跑 `bun scripts/gen-atlas.mjs` 刷新（幂等），语义区（架构地图/资料索引/阶段叙事/决策教训）随代码演进手动维护；确保知识库与最新代码完全一致。
  4. **更新文档**：更新 `docs/` 下 PPT 与 PDF 的**对标版本及详细数据**（测试数、代码行数、维度评分等），并同步更新本地与远程的**操作手册**，确保两处字节一致。

## 开发命令（精确执行）

- 类型检查：`bun run typecheck`（= `tsc --noEmit -p tsconfig.json`，与 CI 同款）
- 测试：`bun run test`（= `bun test --preload ./scripts/bun-solid-preload.ts --path-ignore-patterns=src/webapp`）；单文件：`bun test <路径>`
- 构建：`bun run build`（= `bun build.mjs`；`GYCCODE_SKIP_WEBAPP=1` 跳过 webapp 预构建）
- **标准验证顺序**：`bun run typecheck` → `bun run test`；对外发布再 `bun run build`。
- **不要裸跑 `bun test`**：bunfig 的 `exclude` 对自动发现不生效，会扫入 `src/webapp` 产生 jsdom 假失败。
- **日志在 `~/.local/share/gyccode/log/gyccode.log`**（轮转为 `gyccode.log.1`）。Windows 上 `xdgData` 解析为 `~/.local/share`，**不是** `%LOCALAPPDATA%`；也**不在** `~/.gyc/` 下。排障先看这里：`gyc debug paths` 输出该文件路径与写入状态，`gyc debug info` 打印路径，CLI 首次报错也会自动提示。

## dist 陷阱（必读，极易踩坑）

- `bin/gyc` **只要 `dist/index.js` 存在就优先跑它，不走源码**。只改 `src/` 后直接 `gyc` 会命中旧产物（“改了没生效”九成是这个）。要看源码改动用 `bun run dev`；要让 `gyc` 生效先 `bun run build`。
- 全局 `gyc` 由 **bun 全局安装**（`~/.bun/bin/gyc.exe` 垫片 + `gyc.bunx` 配置），指向 `~/.bun/install/global/node_modules/gyc-code`，该目录是 **Junction → `C:\gyc-code`**，故改源码后 `gyc` 立即生效，无需重装。
- `bin/gyc` 是 **CommonJS + Node 运行时**的启动器，**禁止写入任何 TypeScript 语法**（类型注解、`interface`、`enum` 等）。加一行 `: Promise<void>` 就会让 `node` 在解析阶段抛 `SyntaxError: Unexpected token ':'`，`gyc` 直接起不来。改动后必须 `node --check bin/gyc` 验证。
- `bin/gyc` 不得含 BOM：BOM 会让 `#!/usr/bin/env node` 失效，`node --check` 报错。编辑该文件若工具会自动加 BOM，须手动剥除首 3 字节 `EF BB BF`。

## 生成物（勿手改）

- 一切 `*.gen.ts`、构建产物目录（`dist/`、`dist.tmp/`、`src/webapp/dist/`）、锁文件（`bun.lock`）。需要变更时改**源**并重生，不直接编辑产物。
- `src/gyccode/command-registry.ts` ← `bun run scripts/generate-command-registry.ts`；增删 `src/cli/cmd/*.ts` 后必须重生。

## 环境与依赖

- **禁硬编码敏感信息**：API Key、令牌、密码、内网地址一律走环境变量（`GYCCODE_*` 约定）或配置，不入源码、不入日志、不入提交。
- **依赖豁免**：`effect 4.0.0-beta.83`、`drizzle-orm 1.0.0-rc.2` 版本全锁定；勿升降级。
- 路径别名只在 tsconfig `paths` 里：`@/*`→`src/gyccode/`、`@core/*`→`src/core/`、`@test/*`→`src/gyccode/test/`
- 根 tsconfig 开 `noUncheckedIndexedAccess`：数组/字典下标取值天然是 `T | undefined`，别用 `!` 硬压。
- 单一事实源：`package.json` 的 `version` 字段。发布即打 tag `v<MAJOR>.<MINOR>.<PATCH>`。

## 工作流同步

- **提交即推送**：`.githooks/post-commit` 自动经 `scripts/push-gh-proxy.mjs` 推送 + `scripts/worklog-sync.mjs` 写 Obsidian + `scripts/sync-manual.mjs` 校验手册。失败记 `.git/worklog-sync.log` 不阻塞提交（`git status` 的 `[ahead N]` 交叉核对）。
- **pre-commit 六检**：乱码 / 品牌 / 缺陷模式 / 工作区垃圾 / lint（pre-commit 跳过，CI 跑）/ 类型门禁。查的是 **git index 快照**，故 `git add` 后再改工作区也拦得住。
- **GitHub 直连与代理两条通道都间歇可用**：现两级 `NO_PROXY` 均为空。推送已由 `scripts/push-gh-proxy.mjs` 做通道回落，无需人工干预。本机不要反复盲试直连。
- 钩子脚本从仓库根执行；脚本内中文路径用 `\uXXXX` 转义。

## Windows / PowerShell 操作禁忌

- **含中文的文件一律用 Edit/Write 工具改，禁用 `Get-Content`+`Set-Content` 批量改写**：PowerShell 会按 GBK 误解码中文并吞行尾字节，实测在 `src/tui/routes/session/index.tsx` 上产生数十个 `TS1002`，需 `git checkout --` 回滚重做。
- 终端回显中文乱码通常是控制台码页问题，**不代表文件损坏**；判断依据是 `git diff` 能否正常解析。
- 每次 shell 调用是独立进程，环境变量不跨调用；设了 `$env:X` 后必须**在同一条命令内**用掉。

## 架构速览（仅结构性事实）

- Bun workspaces：`src/{cli,codemode,core,effect-drizzle-sqlite,llm,protocol,schema,tui,ui,webapp}`；`src/gyccode/` 是主包（非 workspace 成员）。
- 入口链：`bin/gyc` → `src/gyccode/index.ts` → TUI `src/cli/cmd/tui.ts` + `src/tui/`；worker `src/cli/tui/worker.ts`。
