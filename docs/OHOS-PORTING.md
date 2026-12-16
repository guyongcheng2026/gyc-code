# OHOS 鸿蒙 PC 6.1+ 移植状态（2026-12-16）

目标：gyccode 在华为 PC 鸿蒙 6.1 操作系统的终端里运行（headless CLI 优先，TUI 走纯 JS fallback）。
约束：**不影响 Windows / macOS 现有功能**——所有改动均为「探测缺失才降级」或「平台分支」，win/mac 路径行为不变。

## 已完成（本次 P0→P2 落地）

| 项 | 文件 | 说明 |
|---|---|---|
| 运行时探测收敛 | `src/core/util/runtime.ts`（新增） | `isBunRuntime`/`runtimeLabel` 单一事实来源 |
| shell.ts 交互式双路径 | `src/gyccode/tool/shell.ts` | `Bun.spawn` → Bun/Node 双分支（Node 走 child_process，等价语义） |
| sandbox 探测去 Bun | `src/gyccode/tool/shell/sandbox.ts` | `Bun.which` → `which` 包（win/mac/linux 全兼容） |
| 插件安装去 Bun | `src/gyccode/plugin/install.ts` | `Bun.spawnSync` → `cross-spawn` |
| webhook 子进程去 Bun | `src/gyccode/server/routes/instance/httpapi/server.ts` | `Bun.spawn` → `child_process` |
| plugin eval 降级 | `src/cli/cmd/plug.ts` | 无 Bun 时结构化提示（bun test 硬依赖，不静默崩溃） |
| typeof Bun 散点收敛 | executor/npm/ws/reply/dialog-doctor/session index 共 6 处 | 语义等价替换 |
| mksh（鸿蒙终端）识别 | `src/core/shell.ts` META + `src/gyccode/tool/shell/id.ts` | mksh 与 ksh 同族 posix 语义，args 走通用 posix 分支 |
| TUI 平台包探测 | `src/cli/tui/layer.ts` | opentui 平台包缺失（鸿蒙）→ 自动走 `runFallbackApp` 完整会话视图；显式 `GYC_TUI_BACKEND=opentui` 不降级；win/mac 探测通过行为不变 |
| PTY 友好失败 | `src/core/pty.ts` | 原生模块缺失 → 可读错误（PTY 不可用，shell 工具不受影响） |
| 预检脚本 | `scripts/verify-ohos-env.mjs`（新增） | 鸿蒙终端一次跑完 11 项检查，输出硬阻塞/降级清单 |
| 交叉编译封装 | `scripts/build-ohos-cross.mjs`（新增） | node-pty OHOS arm64 musl（未实机验证，见不确定性） |
| CI 骨架 | `.github/workflows/ohos-build.yml`（新增） | workflow_dispatch 手动触发 |

既有降级机制盘点（无需改动，直接复用）：
- SQLite：`node:sqlite` 内置（`src/core/database/sqlite.node.ts:1`），零原生编译
- 文件监听：watcher lazy try/catch（`src/core/filesystem/watcher.ts:26-36`，含 linux musl/glibc 包名分支）
- 凭据加密：非 Windows 自动走 `fallback.v1`（AES-256-GCM + 本机密钥，`src/core/util/dpapi.ts`）
- 文件索引 fff：Node 下已声明降级（`src/core/filesystem/fff.node.ts:135`）
- 渲染崩溃降级：app.tsx createCliRenderer catch → 安全模式（`src/tui/app.tsx:337-370`）
- TUI fallback 渲染层：`src/tui/fallback/`（纯 JS，零原生依赖）

## 鸿蒙 PC 部署步骤（待实机执行）

1. 拷贝 `dist/` + `node_modules/`（纯 JS 部分）+ `bin/gyc` 到鸿蒙 PC
2. 终端里跑 `node scripts/verify-ohos-env.mjs`，确认 0 硬阻塞
3. 设 `GYC_NODE=<node 路径>`（若 DevEco CLT 的 node 不在 PATH）后直接 `bin/gyc --version` 冒烟
4. TUI：`GYC_TUI_BACKEND=fallback gyc tui`（或依赖自动探测走 fallback）
5. 需要交互式终端会话时：用 `scripts/build-ohos-cross.mjs` 编 node-pty 并部署产物

## 不确定性清单（实机验证项）

| # | 事项 | 影响 |
|---|---|---|
| 1 | DevEco CLT 内置 node 版本是否 ≥22.5 | node:sqlite 硬依赖；不足则需自编译 OHOS musl node |
| 2 | 鸿蒙 PC 终端对用户自放置 ELF 的执行政策 | 决定 node 供给走 CLT 复用还是签名应用通道 |
| 3 | mksh 对 shell 工具 `-c` + eval 包裹的兼容度 | 已按 ksh 同族处理，需实机跑用例确认 |
| 4 | node-pty OHOS 交叉编译脚本 | 未在真实 NDK 环境验证，产物以加载测试为准 |
| 5 | `@parcel/watcher-linux-arm64-musl` 上游是否发布 | 不发布则 watcher 持续降级（chokidar 轮询），可接受 |

## 测试栈评估（bun:test → vitest）

现状：约 100+ 个 `bun:test` 测试文件，API（describe/test/expect）与 vitest 高度兼容。
结论：**迁移可行但不作为鸿蒙前置项**——鸿蒙 PC 上跑测试需要 vitest（纯 JS npm 包）而非 bun；
建议在需要鸿蒙本机开发时再做机械迁移（import 替换 + bun:test 特有 API 清点），当前开发测试仍在
Windows（Bun/Node）上执行，不受影响。

## 不影响 win/mac 的验证基线（本次已执行）

- `node node_modules/typescript/bin/tsc --noEmit` → 0 错误
- `bun run test` 全量 → 见工作记录（全绿）
- `node dist/index.js --version` 冒烟 → 正常
- 预检脚本 win 实跑：opentui/koffi/node-pty 正确识别为「可加载」，无误降级
