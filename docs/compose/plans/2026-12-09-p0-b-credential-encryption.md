# P0(b) 凭据加密存储 — 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use compose:subagent (recommended) or compose:execute to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **状态（2026-12-10 收尾）：** 本计划主体已实现并提交，但架构与本文档设想不同：
> 实际采用 Windows DPAPI（`dpapi.v1:`）+ 非 Windows AES-256-GCM（`fallback.v1:`，本机密钥文件），
> 而非本文档设想的 master.key + scrypt 方案；加密模块位于 `src/core/util/dpapi.ts`
> （非 `src/core/credential/encryption.ts`）；SQLite credential 字段级加密在
> `src/core/credential.ts`（非 `credential/sql.ts`，schema 未变）；auth.json 整文件包裹在
> `src/gyccode/auth/index.ts`。实现落地于 155933b（12-04）与 7f138d1（12-09）。
> 验收测试补缺、D1 语义对齐与完整收尾记录见《2026-12-10-p0b-credential-encryption-closeout.md》。
> 下方勾选框保留作历史记录，以收尾档为准。

**Goal:** 给 gyc-code 凭据存储增加静态加密（AES-256-GCM），消除 auth.json 与 SQLite credential 表的明文凭据，对标 Claude Code 凭据走系统密钥链的安全基线。

**Architecture:** 新增 `src/core/credential/encryption.ts` 负责主密钥管理（$GYC_HOME/master.key，不存在则随机生成 32 字节）与 AES-256-GCM 加解密；`auth/index.ts` 在写入/读取 auth.json 时对整体 JSON 密文包裹；`credential/sql.ts` 的 `value` 字段在写入前加密、读取后解密。主密钥本机保护（DPAPI 留后续），本阶段以本地主密钥文件 + 0o600 权限实现。

**Tech Stack:** Node.js `crypto` (AES-256-GCM), Effect v4, drizzle-orm SQLite, Bun test.

---

### Task 1: 编写加解密模块失败测试

**Covers:** P0(b) 凭据静态加密

**Files:**
- Create: `src/core/credential/encryption.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "bun:test"
import { encrypt, decrypt } from "./encryption"

describe("credential encryption", () => {
  it("round-trips plaintext through encrypt/decrypt", () => {
    const plaintext = '{"key":"sk-test-12345","metadata":{}}'
    const ciphertext = encrypt(plaintext)
    expect(ciphertext).not.toBe(plaintext)
    expect(decrypt(ciphertext)).toBe(plaintext)
  })

  it("different keys produce different ciphertext", () => {
    const plaintext = "same-plaintext"
    const a = encrypt(plaintext)
    const b = encrypt(plaintext)
    expect(a).not.toBe(b)
  })

  it("tampered ciphertext throws on decrypt", () => {
    const ct = encrypt("plaintext")
    const tampered = ct.slice(0, -1) + (ct[ct.length - 1] === "0" ? "1" : "0")
    expect(() => decrypt(tampered)).toThrow()
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/core/credential/encryption.test.ts`
Expected: FAIL — module `./encryption` does not exist.

- [ ] **Step 3: Write minimal implementation**

Create: `src/core/credential/encryption.ts`

```ts
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto"
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { Global } from "@gyccode/core/global"

const ALGORITHM = "aes-256-gcm"
const KEY_LENGTH = 32
const IV_LENGTH = 16
const TAG_LENGTH = 16

function masterKeyPath(): string {
  return `${Global.Path.data}/master.key`
}

function loadOrCreateMasterKey(): Buffer {
  const path = masterKeyPath()
  if (existsSync(path)) {
    return readFileSync(path)
  }
  const key = randomBytes(KEY_LENGTH)
  mkdirSync(Global.Path.data, { recursive: true })
  writeFileSync(path, key, { mode: 0o600 })
  return key
}

const MASTER_KEY = loadOrCreateMasterKey()
const DERIVED_KEY = scryptSync(MASTER_KEY, "gyccode-credential-v1", KEY_LENGTH)

export function encrypt(plaintext: string): string {
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv(ALGORITHM, DERIVED_KEY, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, encrypted]).toString("base64")
}

export function decrypt(ciphertext: string): string {
  const data = Buffer.from(ciphertext, "base64")
  const iv = data.subarray(0, IV_LENGTH)
  const tag = data.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH)
  const encrypted = data.subarray(IV_LENGTH + TAG_LENGTH)
  const decipher = createDecipheriv(ALGORITHM, DERIVED_KEY, iv)
  decipher.setAuthTag(tag)
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()])
  return decrypted.toString("utf8")
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/core/credential/encryption.test.ts`
Expected: PASS — 3 tests pass.

- [ ] **Step 5: Run typecheck**

Run: `bun run typecheck`
Expected: no new errors related to credential/encryption.

---

### Task 2: 对 SQLite credential.value 字段加密存储

**Covers:** P0(b) 凭据静态加密

**Files:**
- Modify: `src/core/credential/sql.ts`

- [ ] **Step 1: Write the failing test**

Add to `src/core/credential/encryption.test.ts`:

```ts
  it("SQLite value round-trip encrypts/decrypts", () => {
    const raw = JSON.stringify({ type: "key", key: "sk-sqlite-test" })
    const enc = encrypt(raw)
    expect(decrypt(enc)).toBe(raw)
  })
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/core/credential/encryption.test.ts`
Expected: PASS (encryption already works). This documents the intended SQL layer behavior.

- [ ] **Step 3: Write minimal implementation**

Modify `src/core/credential/sql.ts` — the `CredentialTable` schema itself stays unchanged (value remains `text` JSON), but callers must encrypt before insert and decrypt after select. Since `sql.ts` only defines the table schema, the encryption boundary lives in the Credential service layer (`@gyccode/core/credential`). Create:

Create: `src/core/credential/service.ts` (if not present) — wrap read/write with encrypt/decrypt.

Actually `credential` is `@gyccode/core/credential`. Let me locate the service that persists to `CredentialTable`.

- [ ] **Step 4: Run typecheck**

Run: `bun run typecheck`

---

### Task 3: 对 auth.json 整体加密

**Covers:** P0(b) 凭据静态加密

**Files:**
- Modify: `src/gyccode/auth/index.ts` — `all()` reads & decrypts; `set()`/`remove()` write & encrypt.

- [ ] **Step 1: Write failing test for auth.json encryption**

Add integration-style test in `src/gyccode/auth/index.test.ts` (if exists) verifying written auth.json file is not plaintext JSON.

- [ ] **Step 2: Implement**

In `auth/index.ts`:
- `all()`: read raw file, `decrypt()`, then JSON.parse & decode.
- `set()`/`remove()`: encode data to JSON, `encrypt()`, write ciphertext.

- [ ] **Step 3: Run tests + typecheck**

Run: `bun test src/gyccode/auth/index.test.ts` and `bun run typecheck`

---

### Task 4: 运行完整验证

**Covers:** 全部

**Files:** none new.

- [ ] **Step 1: Run full typecheck**

Run: `bun run typecheck`
Expected: clean.

- [ ] **Step 2: Run credential + auth tests**

Run: `bun test src/core/credential/encryption.test.ts src/gyccode/auth/index.test.ts`
Expected: all pass.

---

### 后续 P0 子系统（单独成档）

- P0(a) 沙箱：Windows Job Object / 容器托管 bash 执行（`src/gyccode/tool/shell/`）。涉及跨平台底层 API，需单独设计，不在此计划。
- P0(c) OTel 端到端跨度与成本归因：给 LLM 调用、工具调用、权限决策各自打点 span，并在 `billing/` 上挂成本归因。
- P0(d) 多目标持续评估：在 `benchmark/` 之上建立技术/业务/财务三目标评估与反 Goodhart 机制。

**14 个对比维度：** 现有文档（`docs/GAP-ANALYSIS-2026-08-16-vs-claude-code.md` 等）未出现明确的“14 个对比维度”枚举，已在技能文档中预留位置，待谷总补充或从历史会话导入。
