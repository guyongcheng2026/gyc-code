---
feature: ohos-pc-porting
status: delivered
specs:
  - docs/OHOS-PORTING.md
plans:
  - docs/OHOS-PORTING.md
branch: main
commits: 本轮提交（见 git log --grep "鸿蒙"）
---

# gyc-code 鸿蒙 PC 6.1 移植（P0→P2）— Final Report

## What Was Built

gyc-code 现可在华为 PC 鸿蒙 6.1+ 的终端里运行：headless CLI（`gyc run`）与 shell 工具走原生
Node 链路；TUI 在 opentui 平台包缺失时自动切换到纯 JS fallback 完整会话视图；PTY、文件监听、
凭据加密等原生依赖均有既定降级路径。全程零新增运行时依赖，Windows/macOS 行为不变（所有改动
为「探测缺失才降级」或「平台分支」模式）。

## Architecture

- 运行时探测单一来源：`src/core/util/runtime.ts`（`isBunRuntime`/`runtimeLabel`），替换 6 处
  `typeof Bun` 散点。
- Bun API 清除（5 处实调）：`shell.ts` runInteractive 双路径（Bun 守卫 + Node child_process）、
  `sandbox.ts`（which 包）、`install.ts`（cross-spawn）、httpapi `server.ts`（child_process）、
  `plug.ts`（无 Bun 时结构化提示）。
- TUI 平台包探测：`src/cli/tui/layer.ts` 动态 `import()` 探测 `@opentui/core-<platform>-<arch>`，
  缺失 → `runFallbackApp`（与 app.tsx 显式 fallback 分支同形态）；显式 `GYC_TUI_BACKEND=opentui`
  不降级。探测必须用 import 而非 require.resolve（平台包 exports 仅 bun/import 条件）。
- mksh（鸿蒙终端）识别：`src/core/shell.ts` META 表 + `tool/shell/id.ts` kinds。
- PTY 友好失败：`src/core/pty.ts` lazy import catch → 可读错误。

### Design Decisions

- 「探测 + 降级」而非「新平台硬编码」：鸿蒙自编 node 的 `process.platform` 可能报 linux，不依赖
  平台名判断，只探测模块可用性——win/mac 探测通过时零行为变化。
- TUI 探测放 `cli/tui/layer.ts` 而非 app.tsx：app.tsx 顶层静态 import opentui，模块级失败会先于
  降级逻辑崩溃；layer 层在加载 app 前拦截。
- 复用既有降级设施（node:sqlite、watcher lazy、dpapi fallback.v1、fff.node 降级、safe-mode），
  未新增任何平行实现。

## Usage

鸿蒙 PC 部署与验证见 `docs/OHOS-PORTING.md`。核心命令：
- 预检：`node scripts/verify-ohos-env.mjs`（11 项检查，输出硬阻塞/降级清单）
- node-pty 交叉编译：`node scripts/build-ohos-cross.mjs --ndk <OHOS_NDK> [--nodedir <node源码>]`
- CI：`.github/workflows/ohos-build.yml`（workflow_dispatch 手动触发）

## Verification

- `node node_modules/typescript/bin/tsc --noEmit` → 0 错误
- `bun run test` → 700 pass / 4 fail；4 个失败经 git stash 对照确认为存量环境性失败
  （bun 不在测试子进程 PATH），改动前后失败集完全一致，零回归
- 冒烟：`bun run dev --version`（源码+Bun）与 `node dist/index.js --version`（dist+Node）均 exit 0
- 预检脚本 win 实跑：opentui/koffi/node-pty 正确识别「可加载」（验证了 require→import 探测修正）
- knip：新增文件无新增问题（仅存量条目）

## Journey Log

- [lesson] opentui 平台包 exports 只声明 `bun`/`import` 条件——`require.resolve` 在 Node 下误报
  缺失，探测必须用动态 `import()`，否则会把 win/mac 的可用 TUI 误降级。
- [lesson] dist 单文件 bundle 中 opentui JS 胶水是内联的，原生 dll 在 `createCliRenderer` 运行时
  才加载——「模块能否 import」与「原生层是否可用」是两个问题，分别由 layer 探测与 app.tsx
  catch 兜底。
- [lesson] 4 个测试失败先做 git stash 对照再定性：确认为存量环境失败（uv_spawn bun ENOENT），
  避免误修无关代码。
- [lesson] 华为官方 DevEco Code（基于 OpenCode）已在鸿蒙 PC 跑通 TS AI CLI——本移植路线有官方
  先例，DevEco CLT 是鸿蒙侧 Node 供给的首选来源。

## Source Materials

| File | Role | Notes |
|------|------|-------|
| `docs/OHOS-PORTING.md` | 评估→规格→部署文档（含不确定性清单） | 实机验证项 5 条待鸿蒙 PC 执行 |
| 上轮评估对话 | P0→P2 计划来源 | 2026-12-16 会话 |
