# -*- coding: utf-8 -*-
"""
scripts/manual-content-10.py
《gyccode 操作手册》正文 —— 第二十二章（打包与分发）。
"""
from docx.enum.text import WD_ALIGN_PARAGRAPH

from manual_docx_style import (FONT_BODY, FONT_H1, FONT_H2, SZ_BODY,
                               body, code, h1, h2, h3, h4, note, para, plain,
                               set_run_font, table)


def chapter22(doc):
    h1(doc, "二十二、打包与分发")

    h2(doc, "（一）打包方式")
    body(doc, "gyc-code 可按以下两种方式打包为可在其他电脑上直接安装使用的发行版：")
    table(doc, [
        ["方式", "适用平台", "交付物", "说明"],
        ["Node 运行时 + 应用包", "Windows / macOS", ".exe 安装包 / .dmg 安装包", "随安装包携带 node.exe 运行时与 dist/ 应用包，目标机无需预装 Bun/Node"],
        ["源码直跑", "开发环境", "源码仓库", "仅适用于开发者自行构建，非最终用户发行"],
    ], widths=[4.0, 3.0, 3.2, 4.8])

    h2(doc, "（二）Windows .exe 安装包")
    body(doc, "Windows 下使用 Inno Setup 6 制作安装程序，脚本位于 scripts/package-windows.iss。")
    h3(doc, "1. 安装包内容")
    body(doc, "安装包包含以下内容：")
    code(doc,
         "{app}\\node\\node.exe           随包携带的 Node.js 运行时\n"
         "{app}\\node\\npm*               Node 包管理工具\n"
         "{app}\\node\\npx*               Node 包运行工具\n"
         "{app}\\dist\\*                  构建产物（bun run build 产出）\n"
         "{app}\\gyc.cmd                  Windows 启动入口批处理\n"
         "{app}\\bin\\gyc                 Node 启动器脚本")
    h3(doc, "2. 安装与使用")
    code(doc,
         "# 1. 运行安装程序\n"
         "gyc-code-setup-x64.exe\n\n"
         "# 2. 安装完成后，gyc 命令自动进入系统 PATH\n"
         "gyc --version\n\n"
         "# 3. 首次运行会检查 License 授权，未授权时提示获取 License Key")
    body(doc, "卸载时请使用“控制面板 > 卸载程序”，会同步删除 {app} 目录下的全部文件。")

    h2(doc, "（三）macOS .dmg 安装包")
    body(doc, "macOS 下使用 hdiutil 制作 .dmg 镜像，内含 gyc 命令行二进制与必要依赖。")
    h3(doc, "1. 安装与使用")
    code(doc,
         "# 1. 挂载镜像并拖拽到应用程序目录\n"
         "open gyc-code-macos.dmg\n\n"
         "# 2. 将 gyc 加入 PATH（如未自动添加）\n"
         "echo 'export PATH=\"/Applications/gyc-code.app/Contents/MacOS:$PATH\"' >> ~/.zshrc\n"
         "source ~/.zshrc\n\n"
         "# 3. 验证\n"
         "gyc --version")
    note(doc, "首次运行可能因未经 Apple 公证而被 Gatekeeper 拦截，"
              "需在“系统设置 > 隐私与安全性”中点击“仍要打开”。")

    h2(doc, "（四）版本与命名")
    body(doc, "安装包命名遵循以下规则：")
    table(doc, [
        ["平台", "文件名示例", "说明"],
        ["Windows", "gyc-code-setup-v1.0.0-x64.exe", "Inno Setup 编译产物"],
        ["macOS (Intel)", "gyc-code-v1.0.0-macos-x64.dmg", "hdiutil 制作"],
        ["macOS (Apple Silicon)", "gyc-code-v1.0.0-macos-arm64.dmg", "hdiutil 制作"],
    ], widths=[3.0, 5.2, 6.8])

    h2(doc, "（五）构建命令")
    code(doc,
         "# 1. 构建 dist 应用包\n"
         "bun run build\n\n"
         "# 2. Windows：在安装了 Inno Setup 的机器上执行\n"
         "iscc scripts/package-windows.iss\n\n"
         "# 3. macOS：在 macOS 机器上执行\n"
         "bun run build\n"
         "# 再用 hdiutil 制作 .dmg（具体命令见 scripts/ 目录说明）")
