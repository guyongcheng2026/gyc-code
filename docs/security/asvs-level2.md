# gyc-code OWASP ASVS 第 2 级 (ASVS L2) 对齐文档

对标 OWASP ASVS v4.0.2 第 2 级，针对身份验证、会话管理、访问控制、输入验证、加密存储等提出具体验收项。

## 1. 身份验证 (V2 - Authentication)

| 控制项 | 描述 | 实现位置 | 验收标准 |
|--------|------|----------|----------|
| V2.1 | 用户名与密码复杂度要求 | 权限配置系统 | 密码强度策略生效 |
| V2.2 | 多因素认证 (MFA) | permission/index.ts | 关键操作 MFA 覆盖率 100% |
| V2.3 | 会话令牌生成与熵值 | session/audit | 令牌不可预测，长度 ≥128 位 |
| V2.4 | 认证失败处理与锁定 | itdr-monitor | 异常登录告警延迟 ≤5 分钟 |

## 2. 会话管理 (V3 - Session Management)

| 控制项 | 描述 | 实现位置 | 验收标准 |
|--------|------|----------|----------|
| V3.1 | 会话超时 | permission/index.ts | 临时权限 TTL 自动回收，≤5 分钟 |
| V3.2 | 会话令牌安全存储 | audit/service.ts | 令牌不落明文，经 KMS 加密 |
| V3.3 | 会话废弃与失效 | dualApprovalFirst | 权限过期自动回收，延迟 ≤5 分钟 |
| V3.3 | 并发会话限制 | session-audit | 同一用户并发会话受限 |

## 3. 访问控制 (V4 - Access Control)

| 控制项 | 描述 | 实现位置 | 验收标准 |
|--------|------|----------|----------|
| V4.1 | 权限最小化 | permission/index.ts | 默认拒绝，显式放行 |
| V4.2 | 四岗分离 | permission/index.ts | 四岗分离强制校验通过率 100% |
| V4.3 | 敏感操作双人审批 | permission/index.ts | 关键操作强制双人审批 |
| V4.4 | 直接对象引用保护 | shell/security.ts | 路径围栏校验，越界拒绝 |
| V4.5 | 功能级访问控制 | abac-engine.ts | ABAC 策略覆盖敏感资源 100% |

## 4. 输入验证 (V5 - Input Validation)

| 控制项 | 描述 | 实现位置 | 验收标准 |
|--------|------|----------|----------|
| V5.1 | 所有输入白名单校验 | sast-scan, prompt-guard | 注入点 100% 被覆盖扫描 |
| V5.2 | SQL 注入防护 | sast-scan, db.ts | 参数化查询，无原始字符串拼接 |
| V5.3 | 命令注入防护 | sast-scan, editor.ts | shell:true 已移除，数组传参 |
| V5.4 | 路径遍历防护 | shell/security.ts | 路径围栏，越界拒绝 |
| V5.5 | XSS 防护 | Markdown.tsx | DOMPurify svg:false, mathMl:false |

## 5. 加密存储 (V9 - Cryptography at Rest)

| 控制项 | 描述 | 实现位置 | 验收标准 |
|--------|------|----------|----------|
| V9.1 | 敏感字段不落明文 | dpapi.ts, credential-mask.ts | DPAPI aes-256-gcm, 失败抛异常 |
| V9.2 | 密钥管理 | crypto/kms-local.mjs | 主密钥经 KMS 托管，业务数据经 SM4 加密 |
| V9.3 | 密钥轮换 | crypto/key-rotator.mjs | 密钥周期 ≤90 天，旧版本立即吊销 |
| V9.4 | 随机数生成 | 各模块 | 使用 crypto.randomBytes，非 Math.random |

## 6. 验收标准汇总

| 指标 | 阈值 |
|------|------|
| ASVS L2 控制项覆盖率 | ≥90% |
| 年度复评次数 | ≥1 次 |
| 关键控制项 (MFA, 四岗分离, 双人审批) | 100% 覆盖 |

## 7. 交叉引用

- `docs/security/SSLC.md`：安全开发生命周期总览
- `docs/security/threat-model.md`：STRIDE/PASTA 威胁建模
- `scripts/sast-scan.mjs`：代码扫描
- `scripts/lint-secrets.mjs`：密钥扫描
- `scripts/prompt-guard.mjs`：提示词注入防护

---
文档版本：v1.0
编制日期：2026-12
维护者：gyc-code 安全工作组
