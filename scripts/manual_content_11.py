# -*- coding: utf-8 -*-
"""
scripts/manual-content-11.py
《gyccode 操作手册》正文 —— 第二十三章（License 授权控制）。
"""
from docx.enum.text import WD_ALIGN_PARAGRAPH

from manual_docx_style import (FONT_BODY, FONT_H1, FONT_H2, SZ_BODY,
                               body, code, h1, h2, h3, h4, note, para, plain,
                               set_run_font, table)


def chapter23(doc):
    h1(doc, "二十三、License 授权控制")

    h2(doc, "（一）授权概述")
    body(doc, "gyc-code 采用 License 授权机制，核心功能在取得有效授权前受限。"
              "授权基于“非对称签名 + 对称加密”双层保护：")
    table(doc, [
        ["层次", "算法", "作用", "密钥存放"],
        ["签名层", "Ed25519", "验证 License Key 真伪，防伪造", "客户端仅内嵌公钥，私钥仅留在离线生成工具"],
        ["加密层", "AES-256-GCM", "加密 License 载荷，防篡改/防读取", "与签名私钥同一套离线管理"],
    ], widths=[2.6, 3.0, 4.4, 5.0])

    h2(doc, "（二）机器绑定")
    body(doc, "License 与目标机器绑定，防止许可文件在不同机器间直接复制使用。"
              "机器指纹采集多源硬件标识（平台、架构、主机名、用户名、主目录、临时目录、网卡 MAC），"
              "取 SHA-256 作为 deviceId。")
    code(doc, "gyc license fingerprint   # 输出当前机器的 deviceId")

    h2(doc, "（三）License Key 生成（离线）")
    body(doc, "由管理员在离线生成机器上执行，私钥与内容加密密钥不入仓库、不随安装包分发。")
    code(doc,
         "LICENSE_SIGN_PRIVATE_KEY_PEM=\"$(cat license_sign_private.pem)\"\n"
         "LICENSE_CONTENT_KEY_HEX=\"<32字节十六进制>\"\n"
         "bun scripts/gen-license.mjs \\\n"
         "  --device-id <DEVICE_ID> \\\n"
         "  --expires-at <UNIX_毫秒，0表示永久> \\\n"
         "  --features <功能权限位掩码>")
    body(doc, "输出为单行字符串，形如 `gyc-lic-v1:...`，通过邮件或即时通讯发送给用户。")
    h3(doc, "1. 功能权限位掩码")
    table(doc, [
        ["位", "名称", "含义"],
        ["0", "基础功能", "CLI 命令、对话等最小可用集"],
        ["1", "模型快照", "模型目录与快照刷新"],
        ["2", "跨终端同步", "多终端会话同步"],
        ["3", "工作流自动提交", "任务结束自动快照与提交"],
    ], widths=[1.6, 4.0, 9.4])

    h2(doc, "（四）License 激活")
    body(doc, "用户在目标机器上执行激活命令，将 License Key 写入本地许可文件。")
    code(doc, "gyc license activate <LICENSE_KEY>")
    body(doc, "激活后，许可文件保存至 `~/.gyc/license/license.dat`，文件权限为 0o600，"
              "仅当前用户可读。后续启动直接读取该文件，无需重复输入 Key。")

    h2(doc, "（五）验证与放行")
    body(doc, "程序启动时按以下顺序验证 License：")
    code(doc,
         "1. Ed25519 验签：验证 License Key 签名是否合法\n"
         "2. AES-GCM 解密：解密 License 载荷\n"
         "3. 设备绑定：校验 payload.deviceId 与当前机器指纹是否一致\n"
         "4. 过期检查：校验 payload.expiresAt 是否已过")
    body(doc, "任何环节失败均拒绝放行，并写入审计日志。")
    h3(doc, "1. 功能权限放行")
    body(doc, "各命令按 `features` 掩码决定是否放行：")
    code(doc,
         "requireFeature(FEATURE_MODEL_SNAPSHOT)   # 模型快照刷新\n"
         "requireFeature(FEATURE_CROSS_TERMINAL)     # 跨终端同步\n"
         "requireFeature(FEATURE_WORKFLOW_AUTO_COMMIT)  # 工作流自动提交")
    body(doc, "未授权时退出码为 10，并提示联系管理员获取 License Key。")

    h2(doc, "（六）审计留痕")
    body(doc, "授权相关事件（激活成功、激活失败、过期、功能拒绝）均写入"
              "错误审计表 `error_audit`，满足等保审计留痕要求。")
    code(doc, "gyc db query \"SELECT * FROM error_audit WHERE scope='license' ORDER BY time_created DESC\"")

    h2(doc, "（七）离线与在线模式")
    table(doc, [
        ["模式", "适用场景", "操作流程"],
        ["离线", "无网络环境、内网机器、一次性分发", "用户运行 gyc license fingerprint 导出设备码 → 管理员用 gen-license.mjs 生成 Key → 用户 gyc license activate 导入"],
        ["在线", "有网络、需集中管控", "客户端将 deviceId 发至 License 服务端，服务端返回签名后的 License Key（接口预留，首版未实现服务端）"],
    ], widths=[2.6, 4.4, 8.0])

    h2(doc, "（八）安全边界")
    note(doc, "客户端可被反编译，内嵌公钥可被提取，但私钥不在客户端，"
              "攻击者无法伪造新 License Key。机器指纹在虚拟机/容器中可能重复，"
              "建议由管理员一次性重置绑定。离线场景下系统时钟可被篡改，"
              "生产环境建议与在线服务端校验时间戳。")
