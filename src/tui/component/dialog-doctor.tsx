import { TextAttributes } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { InstallationChannel, InstallationVersion } from "@gyccode/core/installation/version"
import { Runtime } from "@gyccode/core/util/runtime"
import { createMemo, createResource, For, Show } from "solid-js"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { useSync } from "../context/sync"
import { useLocal } from "../context/local"
import { useClipboard } from "../context/clipboard"
import { useToast } from "../ui/toast"
import { useBindings } from "../keymap"
import { describeOS, describeTerminal } from "../util/system"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

type CheckResult = {
  label: string
  value: string
  status: "ok" | "warn" | "error"
  detail?: string
}

async function checkCommand(cmd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(cmd, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    })
    // split 至少返回一个元素，缺失时按空字符串处理，与原有运行时行为一致
    return stdout.trim().split("\n")[0] ?? ""
  } catch {
    return null
  }
}

export function DialogDoctor() {
  const { theme, mode, locked } = useTheme()
  const renderer = useRenderer()
  const dialog = useDialog()
  const sync = useSync()
  const local = useLocal()
  const clipboard = useClipboard()
  const toast = useToast()

  dialog.setSize("large")

  // 外部工具版本检查异步并行执行，避免 execSync 阻塞渲染线程
  const [toolResource] = createResource(() =>
    Promise.all([checkCommand("git"), checkCommand("rg")]).then(([gitVer, rgVer]) => ({ gitVer, rgVer })),
  )

  const checks = createMemo<CheckResult[]>(() => {
    const tools = toolResource.latest ?? { gitVer: null as string | null, rgVer: null as string | null }
    const results: CheckResult[] = []

    // 版本信息
    results.push({
      label: "gyccode 版本",
      value: `${InstallationVersion} (${InstallationChannel})`,
      status: "ok",
    })

    // 运行时检查
    results.push({
      label: "Node.js",
      value: process.versions.node,
      status: "ok",
    })
    results.push({
      label: "Bun",
      value: Runtime.isBunRuntime ? Bun.version : "未检测到",
      status: Runtime.isBunRuntime ? "ok" : "warn",
    })

    // OS 和终端
    results.push({
      label: "操作系统",
      value: describeOS(),
      status: "ok",
    })
    results.push({
      label: "终端",
      value: describeTerminal(),
      status: "ok",
    })

    // 主题模式：终端探测值 → 生效值（锁定时以锁定为准）
    results.push({
      label: "主题模式",
      value: `${renderer.themeMode ?? "未探测"} → ${mode()}${locked() ? "（已锁定）" : ""}`,
      status: "ok",
    })

    // 外部工具检查
    const gitVer = tools.gitVer
    results.push({
      label: "Git",
      value: gitVer ?? "未安装",
      status: gitVer ? "ok" : "error",
      detail: gitVer ? undefined : "Git 未安装或不在 PATH 中，版本控制功能不可用",
    })

    const rgVer = tools.rgVer
    results.push({
      label: "ripgrep",
      value: rgVer ?? "未安装",
      status: rgVer ? "ok" : "warn",
      detail: rgVer ? undefined : "ripgrep 未安装，搜索功能将使用降级模式",
    })

    // MCP 连接状态
    const mcpCount = Object.keys(sync.data.mcp).length
    const mcpConnected = Object.values(sync.data.mcp).filter((m) => m.status === "connected").length
    results.push({
      label: "MCP 服务器",
      value: `${mcpConnected}/${mcpCount} 已连接`,
      status: mcpCount === 0 ? "warn" : mcpConnected === mcpCount ? "ok" : "error",
      detail: mcpCount === 0 ? "未配置 MCP 服务器" : undefined,
    })

    // LSP 连接状态
    const lspCount = sync.data.lsp.length
    const lspConnected = sync.data.lsp.filter((l) => l.status === "connected").length
    results.push({
      label: "LSP 服务器",
      value: `${lspConnected}/${lspCount} 已连接`,
      status: lspCount === 0 ? "warn" : lspConnected === lspCount ? "ok" : "error",
    })

    // 当前模型
    const model = local.model.current()
    results.push({
      label: "当前模型",
      value: model ? `${model.providerID}/${model.modelID}` : "未选择",
      status: model ? "ok" : "warn",
    })

    return results
  })

  const hasErrors = createMemo(() => checks().some((c) => c.status === "error"))
  const hasWarnings = createMemo(() => checks().some((c) => c.status === "warn"))

  const summary = createMemo(() => {
    if (hasErrors()) return { text: "发现问题，请查看下方详情", color: theme.error }
    if (hasWarnings()) return { text: "部分检查项有警告", color: theme.warning }
    return { text: "所有检查通过", color: theme.success }
  })

  const copy = () => {
    const text = checks()
      .map((c) => `${c.label}: ${c.value}${c.detail ? ` (${c.detail})` : ""}`)
      .join("\n")
    void clipboard
      .write?.(text)
      .then(() => toast.show({ message: "诊断信息已复制到剪贴板", variant: "info" }))
      .catch(toast.error)
  }

  useBindings(() => ({
    bindings: [{ key: "return", desc: "复制诊断信息", group: "对话框", cmd: copy }],
  }))

  const statusColor = (status: CheckResult["status"]) =>
    status === "ok" ? theme.success : status === "warn" ? theme.warning : theme.error

  const statusIcon = (status: CheckResult["status"]) =>
    status === "ok" ? "✓" : status === "warn" ? "⚠" : "✗"

  return (
    <box paddingLeft={2} paddingRight={2} gap={1} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.text} attributes={TextAttributes.BOLD}>
          Doctor — 环境诊断
        </text>
        <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>
      <text fg={summary().color}>
        <b>{summary().text}</b>
      </text>
      <box>
        <For each={checks()}>
          {(check) => (
            <box flexDirection="row" gap={1}>
              <text flexShrink={0} fg={statusColor(check.status)}>
                {statusIcon(check.status)}
              </text>
              <text flexShrink={0} fg={theme.textMuted}>
                {check.label.padEnd(16)}
              </text>
              <text fg={theme.text} wrapMode="word">
                {check.value}
              </text>
            </box>
          )}
        </For>
      </box>
      <Show when={checks().some((c) => c.detail)}>
        <box gap={1}>
          <For each={checks().filter((c) => c.detail)}>
            {(check) => (
              <text fg={theme.warning} wrapMode="word">
                {check.label}: {check.detail}
              </text>
            )}
          </For>
        </box>
      </Show>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.textMuted}>反馈问题时请附带此信息。</text>
        <text onMouseUp={copy}>
          <span style={{ fg: theme.text }}>
            <b>复制</b>
          </span>{" "}
          <span style={{ fg: theme.textMuted }}>enter</span>
        </text>
      </box>
    </box>
  )
}
