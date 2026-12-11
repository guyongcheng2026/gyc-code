# gyccode 数据驻留白皮书（H1 · 主权云与数据驻留）

> 目标：让金融、政企等对数据驻留敏感的组织，能够清晰回答「数据在哪、谁可访问、如何不出域」。
> 本文与实现一一对应（file:line 可核查），随版本演进。

## 一、数据分类与驻留位置

| 数据类别 | 内容 | 驻留位置 | 是否出网 |
|---|---|---|---|
| 会话数据 | 消息、工具调用记录、文件改动、成本快照 | 本地 SQLite（WAL） | 否 |
| 成本账本 | append-only 账本、任务级成本快照 | 本地 SQLite | 否 |
| 记忆数据 | 用户画像 USER.md、项目记忆 gyccode_memory.md | `$GYC_HOME/memory/`（0o600） | 否 |
| 技能数据 | SKILL.md、账本、版本与信任评级 | `$GYC_HOME/memory/<project>/skills/` | 否 |
| 模型目录缓存 | models-dev 目录与 ETag | 本地缓存目录 | 仅拉取目录元数据 |
| 凭据 | API Key / OAuth | DPAPI / keychain 加密落盘 | 否 |
| License | 签名 License / 手册号注册表 | `$GYC_HOME/license/`（0o600） | 否 |

## 二、出网边界（仅三类）

1. **模型推理请求**：仅发送当前会话上下文到用户配置的模型服务商；服务商可替换为**私有化部署端点**（`provider.baseURL` 指向内网网关）。
2. **模型目录拉取**：models-dev 目录元数据（304/ETag 缓存，不含业务数据）。
3. **用户显式触发的网络工具**：webfetch / browser / websearch，均在权限裁决下逐次确认。

除此之外**没有任何遥测上报**：无使用统计、无崩溃上报、无行为分析。

## 三、企业私有化部署模式

- **完全离线模式**：`provider.baseURL` 指向内网模型网关（vLLM / Ollama / 私有 OpenAI 兼容端点），目录缓存随安装包预置，全链路不出域。
- **数据目录重定向**：`GYCCODE_DATA` / `GYC_HOME` 指向企业受控盘（配合磁盘加密与备份策略）。
- **审计对接**：error_audit 与 decision_trace 事件表可按企业 SIEM 格式导出（D2 归因查询 API）。
- **权限最小化**：`permission` 配置按工具+路径规则目录下发（C1），沙箱按平台强制（C2：Job Object / bubblewrap / seatbelt）。

## 四、合规映射（供等保 / 金融科技评估）

| 要求 | gyccode 对应能力 |
|---|---|
| 数据不出境/不出域 | 本地优先架构 + 私有模型端点 + 无遥测 |
| 操作可审计 | append-only 账本、decision_trace、error_audit |
| 权限最小化 | 五级权限模式 + 规则目录 + 沙箱 |
| 凭据保护 | DPAPI/keychain 加密，落盘前保护 |
| 供应链可信 | 技能/插件签名与信任分级（F2/F4） |

## 五、边界声明

- 模型服务商侧的数据处理政策由服务商决定；选择私有端点即可完全闭环。
- 用户显式授权的网络工具（webfetch 等）会产生出网流量，属用户主动行为。
