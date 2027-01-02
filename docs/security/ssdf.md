# gyc-code 安全开发生命周期 (SSDF) 对齐文档

对标 NIST SP 800-218《安全软件开发框架》(SSDF)，四个实践组：PS（准备组）、PW（保护产品组）、RV（漏洞修复组）、SI（软件供应商组）。

## 1. PS - 准备组 (Prepare the Organization)

### PS.1 定义安全需求
- 在需求分析阶段梳理安全需求，明确哪些数据可处理、哪些禁止外发，哪些操作需要四岗分离。
- 文档：`docs/security/ssdf.md`（本文）、`docs/security/threat-model.md`

### PS.2 识别安全角色与职责
- 安全负责人：维护本文档及威胁模型
- 开发负责人：执行代码扫描与依赖检查
- 运维负责人：维护构建签名与 SBOM 产物

### PS.3 制定安全计划
- 每季度进行一次 SSDF 自评，覆盖率目标 ≥90%
- 安全活动有留痕：扫描报告写入 `security/scan-results/`，签名产物写入 `dist/signatures/`、`dist/provenance/`

## 2. PW - 保护产品 (Protect the Product)

### PW.1 防篡改构建
- 构建产物签名：`scripts/build-sign-verify.mjs`（Ed25519 自研签名）
- 构建来源证明：`scripts/slsa-provenance.mjs`（SLSA Level ≥2）
- 依赖包完整性：`scripts/lockfile-verify.mjs`（bun.lock SHA256 基准比对）

### PW.2 依赖漏洞扫描
- 依赖风险评分：`scripts/dependency-score.mjs`（已知漏洞版本评分为 0，自动拦截）
- 依赖混淆防御：`scripts/dependency-guard.mjs`（计划中）

### PW.3 代码扫描
- 注入/凭据/路径穿越扫描：`scripts/sast-scan.mjs`
- 硬编码密钥扫描：`scripts/lint-secrets.mjs`
- SBOM 生成：`scripts/sbom-gen.mjs`

## 3. RV - 漏洞修复 (Remediate Vulnerabilities)

### RV.1 漏洞分级
- P1（致命）≤4 小时，P2（严重）≤24 小时，P3（一般）≤72 小时
- 文档：`docs/security/sla.md`

### RV.2 漏洞情报订阅
- CVE/CNNVD 实时订阅：`scripts/vuln-watch.mjs`

### RV.3 自动化补丁推送
- 修复验证报告：`scripts/auto-patch.mjs`

## 4. SI - 软件供应商 (Secure the Software Supplier)

### SI.1 供应商安全评估
- 模型供应商背景调查：`scripts/model-supply-check.mjs`（计划中）

### SI.2 签名验证
- 构建产物签名验证：`scripts/build-sign-verify.mjs`
- 插件签名校验：`loader.ts`/`install.ts`（计划中）

## 5. 验收标准

| 指标 | 阈值 |
|------|------|
| SSDF 实践覆盖率 | ≥90% |
| 每季度自评次数 | ≥1 次 |
| 构建产物签名覆盖率 | 100% |
| 依赖漏洞扫描覆盖率 | 100% |
| 关键补丁修复时效 | P1≤4h, P2≤24h, P3≤72h |

## 6. 交叉引用

- `docs/security/SSLC.md`：安全开发生命周期总览
- `docs/security/sla.md`：修复 SLA
- `docs/security/incident-response.md`：应急响应与演练
- `scripts/sast-scan.mjs`：代码扫描脚本
- `scripts/lint-secrets.mjs`：密钥扫描脚本

---
文档版本：v1.0
编制日期：2026-12
维护者：gyc-code 安全工作组
