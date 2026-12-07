# 打包模式决策记录

## 决策
**采用「Node 运行时 + dist/ 应用包」模式，放弃 `bun build --compile` 单文件编译。**

## 依据
- `bun build --compile ./src/gyccode/index.ts --outfile gyc-test.exe` 编译成功，但运行时报错：`No such built-in module: node:sqlite`。
- 原因：`--compile` 使用 Bun 运行时（Bun v1.3.14），而代码依赖 `node:sqlite`（Node.js 原生模块，`src/core/database/sqlite.node.ts:1`），Bun 不提供该内置模块。
- 现有架构：`bin/gyc` 是 Node 启动器，优先运行 `dist/index.js`（`build.mjs` 默认 `GYC_RUNTIME=node`，产出 Node 目标产物，依赖 `node:sqlite`）。
- 因此单文件编译模式与代码依赖不兼容，不具备可行性。

## 最终打包方案
| 组件 | 内容 | 来源 |
|------|------|------|
| 运行时 | `node.exe` + 必要 DLL | 系统已安装 Node，或安装包随行携带 |
| 应用包 | `dist/` 全目录（Node 目标产物） | `bun run build`（`build.mjs`） |
| 启动入口 | `bin/gyc`（Node 脚本）或 `gyc.exe` 微型 native launcher | 仓库现有 `bin/gyc` |
| 安装包 | Windows：Inno Setup 生成 `.exe`；macOS：`hdiutil` 生成 `.dmg` | 第 3/4 阶段 |

## 授权控制（并行推进）
- License 载荷：`ver/keyId/deviceId/expiresAt/features/issuedAt`
- 签名：Ed25519（客户端仅内嵌公钥，私钥仅留在离线生成工具）
- 加密：AES-256-GCM（载荷加密，防篡改/防读取）
- 机器绑定：跨平台设备指纹（Windows `wmic`、macOS `system_profiler`/`ioreg`）
- 许可存储：`~/.gyc/license/license.dat`（`0o600`，仅当前用户可读）
- 审计落库：复用现有 `error_audit` 表（`level` 列 + `idx_error_audit_level_time` 索引，`src/core/session/sql.ts:258,265`）

## 回滚
若授权模块导致启动崩溃，`src/gyccode/index.ts` 改为环境变量 `GYCCODE_SKIP_LICENSE=1` 绕过，保持产品可用。
