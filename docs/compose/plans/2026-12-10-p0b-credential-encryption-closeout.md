# P0(b) 凭据加密存储 — 验收与收尾实施计划（已执行）

> **For agentic workers:** REQUIRED SUB-SKILL: Use compose:subagent (recommended) or compose:execute to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 验收已落地的凭据静态加密实现，补齐测试缺口，消除一处「解密失败密文当明文上送」的暴露面，完成计划文档收尾与提交推送。

**Architecture:** 不重写加密层。P0(b) 主体已实现且优于 2026-12-09 文档设想（Windows DPAPI + 非 Windows AES-256-GCM 兜底，取代 master.key+scrypt 方案）。本计划只做四件事：行为锁定测试、两条加密边界的验收测试、一个安全行为对齐（D1）、文档勘误。

**Tech Stack:** Bun test、Effect v4 beta、drizzle-orm（`:memory:`）、node:crypto。

---

## 探索结论（现状核实，全部带证据）

| # | 事实 | 证据 |
|---|------|------|
| 1 | 加密原语已实现：win32 走 DPAPI（`dpapi.v1:`），非 Windows 走 AES-256-GCM（`fallback.v1:`，密钥文件 `~/.gyc/credentials/secret.key` 0600 + legacy 只读回退），无前缀明文直通平滑迁移 | `src/core/util/dpapi.ts` |
| 2 | SQLite credential 表已字段级加密（key/refresh/access），解密失败条目丢弃+告警 | `src/core/credential.ts:59-93` |
| 3 | auth.json 已整文件包裹（读写均 `protectSecret`，0o600），历史明文自动迁移 | `src/gyccode/auth/index.ts` |
| 4 | mcp-auth.json 已字段级加密且有测试 | `src/gyccode/mcp/auth.ts:157-195`、`mcp/auth.test.ts` |
| 5 | 实现落地于 `155933b`（12-04）与 `7f138d1`（12-09） | `git log --follow` |
| 6 | 收尾前测试仅 3 个用例（round-trip/防双包/明文直通） | `src/core/util/dpapi.test.ts` |

**测试缺口**：G1 篡改密文行为未锁定；G2 随机 IV 未测；G3 SQLite credential 加密零测试；G4 auth.json 加密零测试。

**设计决策 D1（谷总已确认按建议执行）**：`fallback.v1:` 解密失败由「返回原值」（密文串会被当作 API key 上送 provider）改为**抛错**，由调用方丢弃凭据或报错，与 `dpapi.v1:` 分支语义及 `src/core/credential.ts:60-61` 注释哲学一致。

---

## 任务与执行结果

### Task 1: dpapi 原语行为锁定测试 ✅

- [x] 追加用例：同明文两次加密密文不同（随机 IV）、`dpapi.v1:` 篡改密文解密抛错（win32 条件跳过）
- [x] 验证：`bun test src/core/util/dpapi.test.ts` → **5 pass 0 fail**
- [x] 提交：`342421f`

### Task 2: SQLite credential 字段级加密验收测试 ✅

- [x] `src/core/credential.ts` 导出 `layer`（可测性导出，仅可见性）
- [x] 新建 `src/core/credential.test.ts`（3 用例）：密文落库+读回明文 round-trip、垃圾密文条目被丢弃且不抛出、update 换值重新加密。装配：`Layer.merge(Credential.layer.pipe(Layer.provide(Database.testLayer)), Database.testLayer)`（同一 Layer 实例引用共享 `:memory:` 库）
- [x] 验证：`bun test src/core/credential.test.ts` → **3 pass 0 fail**；`node node_modules/typescript/bin/tsc --noEmit` → 0 错误
- [x] 提交：`19c1edc`

### Task 3: auth.json 整文件包裹验收测试 ✅

- [x] `src/gyccode/auth/index.ts` 导出 `layer`（可测性导出，仅可见性）
- [x] 新建 `src/gyccode/auth/index.test.ts`（3 用例）：set() 落盘为密文且明文不出现在任何位置、all() 密文 round-trip、历史明文 JSON 平滑迁移。FSUtil 用内存 Map 桩（语义对齐 `fs-util.ts:101-114`），Credential.Service 用记录桩，**绝不触碰真实凭据目录**
- [x] 验证：**3 pass 0 fail**；tsc 0 错误
- [x] 提交：`580f8f7`

### Task 4: D1 — fallback 解密失败抛错 + auth 读路径守卫 ✅（TDD 红灯先行）

- [x] 红灯：`dpapi.test.ts` 增「fallback.v1 坏密文解密抛错」（GYCCODE_MEMORY_HOME 隔离临时目录）；`auth/index.test.ts` 增「密文不可解时 all() 返回 AuthError」。实测双双转红
- [x] 实现：`dpapi.ts` fallback 分支解密失败抛错（同步更新文件头与 legacy 密钥注释）；`auth/index.ts` `all()` 解密/解析段包 try/catch，失败返回类型化 `AuthError`（**绝不降级空表**，防 set/remove 以空表覆写清空其它凭据）
- [x] 绿灯：4 文件 18 用例 **18 pass 0 fail**（含 mcp/credential 回归）；tsc 0 错误
- [x] 提交：`0b83d3d`

### Task 5: 文档勘误与收尾归档 ✅

- [x] 《2026-12-09-p0-b-credential-encryption.md》头部加状态块：标注已实现、架构差异、以本收尾档为准
- [x] 本收尾档落盘于 `docs/compose/plans/2026-12-10-p0b-credential-encryption-closeout.md`

### Task 6: 全量验证 + 推送

- [ ] `node node_modules/typescript/bin/tsc --noEmit` → 0 错误
- [ ] `bun run test` → 与基线（37 个既有失败，均与凭据链路无关）对比不新增失败
- [ ] `GYCCODE_SKIP_WEBAPP=1 bun run build` → 产物构建成功
- [ ] 提交文档 → post-commit 自动推送 → `git status` 与 origin/main 对齐确认

---

## 风险点与回滚（执行记录）

| 风险 | 处置 | 回滚 |
|------|------|------|
| D1 行为变更影响跨机迁移场景 | 行为从「密文当明文上送」变为「条目丢弃+告警+重登录恢复」，与 credential 既有哲学一致 | 独立 commit `0b83d3d`，`git revert` 即恢复 |
| 测试污染真实凭据目录 | 全部走内存桩/`:memory:`/GYCCODE_MEMORY_HOME 隔离临时目录，测试不触碰 `Global.Path.data` 真实文件 | 删除测试文件即可 |
| `export layer` 可见性变更 | 无逻辑变化，tsc+全量测试守护 | revert 对应 commit |
| DPAPI 测试依赖本机 crypt32 | win32 判定条件跳过（`win32Only`），Linux CI 自动跳过 | — |
| effect 4.0-beta API 差异 | `Cause.failureOption`/`Effect.either` 不存在，改用 `Effect.catch`（仓库既有模式） | — |

## 验收标准达成情况

- 加密原语行为全部锁定（round-trip/防双包/明文直通/篡改抛错/随机 IV）
- 两条加密边界（SQLite credential / auth.json）均有密文落盘断言，明文暴露面 = 0
- D1 暴露面已消除，mcp/credential/auth 全链路回归通过
- 文档与实现一致，历史档已勘误标注
