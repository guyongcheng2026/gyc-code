import {
  batch,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
  untrack,
  useContext,
} from "solid-js"

import path from "node:path"
import { mkdir, writeFile } from "node:fs/promises"
import { Runtime } from "@gyccode/core/util/runtime"
import { useRoute, useRouteData } from "../../context/route"
import { useProject } from "../../context/project"
import { useSync } from "../../context/sync"
import { useEvent } from "../../context/event"
import { SplitBorder } from "../../ui/border"
import { useTuiPaths, useTuiTerminalEnvironment } from "../../context/runtime"
import {
  VIRTUAL_DEFAULT_STATE,
  virtualEnsureVisible,
  virtualExpandMore,
  virtualOnNewMessage,
  virtualRenderFrom as virtualRenderFromFn,
  type VirtualWindowState,
} from "./virtual-window"
import { Spinner } from "../../component/spinner"
import { createSyntaxStyleMemo, generateSubtleSyntax, selectedForeground, useTheme } from "../../context/theme"
import { BoxRenderable, ScrollBoxRenderable, addDefaultParsers, TextAttributes, RGBA } from "@opentui/core"
import { Prompt, type PromptRef } from "../../component/prompt"
import { NextStepHint } from "../../component/next-step-hint"
import type {
  AssistantMessage,
  Part,
  Provider,
  ToolPart,
  UserMessage,
  TextPart,
  ReasoningPart,
  SessionStatus,
} from "@gyccode/protocol/v2"
import { useLocal } from "../../context/local"
import { Locale } from "../../util/locale"
import { webSearchProviderLabel } from "../../util/tool-display"
import { useRenderer, useTerminalDimensions, type JSX } from "@opentui/solid"
import { useSDK } from "../../context/sdk"
import { useEditorContext } from "../../context/editor"
import { openEditor } from "../../editor"
import { useDialog } from "../../ui/dialog"
import { DialogAlert } from "../../ui/dialog-alert"
import { TodoItem } from "../../component/todo-item"
import { DialogMessage } from "./dialog-message"
import type { PromptInfo } from "../../component/prompt/history"
import { DialogConfirm } from "../../ui/dialog-confirm"
import { DialogTimeline } from "./dialog-timeline"
import { DialogForkFromTimeline } from "./dialog-fork-from-timeline"
import { DialogSessionRename } from "../../component/dialog-session-rename"
import { Sidebar } from "./sidebar"
import { SubagentFooter } from "./subagent-footer"
import { filetype } from "../../util/filetype"
import parsers from "../../parsers-config"
import { errorMessage } from "../../util/error"
import { Toast, useToast } from "../../ui/toast"
import { useKV } from "../../context/kv"
import stripAnsi from "strip-ansi"
import { usePromptRef } from "../../context/prompt"
import { useEpilogue } from "../../context/epilogue"
import { normalizePath } from "../../util/path"
import { PermissionPrompt } from "./permission"
import { QuestionPrompt } from "./question"
import { DialogExportOptions } from "../../ui/dialog-export-options"
import * as Model from "../../util/model"
import { formatTranscript } from "../../util/transcript"
import { sessionEpilogue } from "../../util/presentation"
import { setPreLayoutSiblingMargin } from "../../util/layout"
import { useTuiConfig } from "../../config"
import { useClipboard } from "../../context/clipboard"
import { nextThinkingMode, reasoningSummary, useThinkingMode, type ThinkingMode } from "../../context/thinking"
import { getScrollAcceleration } from "../../util/scroll"
import { createFpsController } from "../../util/target-fps"
import { createStreamingState } from "../../util/streaming-state"
import { renderScaleFor } from "../../util/render-scale"
import { collapseToolOutput } from "../../util/collapse-tool-output"
import { LimitedContent } from "../../component/limited-content"
import { LARGE_SESSION_THRESHOLD, probeTerminal, sessionTargetFps } from "../../fallback/capability"
import { usePluginRuntime } from "../../plugin/runtime"
import { DialogRetryAction } from "../../component/dialog-retry-action"
import { DialogCost } from "../../component/dialog-cost"
import { DialogContextInfo } from "../../component/dialog-context-info"
import { DialogRewind } from "../../component/dialog-rewind"
import { DialogPlan } from "../../component/dialog-plan"
import { DialogSummary } from "../../component/dialog-summary"
import { getRevertDiffFiles } from "../../util/revert-diff"
import { GYCCODE_BASE_MODE, useBindings, useCommandShortcut, useGyccodeKeymap } from "../../keymap"
import { usePathFormatter } from "../../context/path-format"
import { LocationProvider } from "../../context/location"
import { DialogPrompt } from "../../ui/dialog-prompt"
import { DialogSelect } from "../../ui/dialog-select"
import { InstallationVersion } from "@gyccode/core/installation/version"
import * as TuiKeybind from "../../config/keybind"
import { settled } from "../../util/fire-and-forget"

addDefaultParsers(parsers.parsers)

const GO_UPSELL_FREE_TIER_LAST_SEEN_AT = "go_upsell_last_seen_at"
const GO_UPSELL_FREE_TIER_DONT_SHOW = "go_upsell_dont_show"
const GO_UPSELL_ACCOUNT_RATE_LIMIT_LAST_SEEN_AT = "go_upsell_account_rate_limit_last_seen_at"
const GO_UPSELL_ACCOUNT_RATE_LIMIT_DONT_SHOW = "go_upsell_account_rate_limit_dont_show"
const GO_UPSELL_WINDOW = 86_400_000 // 24 hrs
const GO_UPSELL_PROVIDERS = new Set(["gyccode", "gyccode-go"])

export const alwaysSeparate = new WeakSet<BoxRenderable>()

type RetryAction = Extract<SessionStatus, { type: "retry" }>["action"]

function goUpsellKeys(action: RetryAction) {
  if (!action) return
  if (!GO_UPSELL_PROVIDERS.has(action.provider)) return
  if (action.reason === "free_tier_limit") {
    return {
      lastSeenAt: GO_UPSELL_FREE_TIER_LAST_SEEN_AT,
      dontShow: GO_UPSELL_FREE_TIER_DONT_SHOW,
    }
  }
  if (action.reason === "account_rate_limit") {
    return {
      lastSeenAt: GO_UPSELL_ACCOUNT_RATE_LIMIT_LAST_SEEN_AT,
      dontShow: GO_UPSELL_ACCOUNT_RATE_LIMIT_DONT_SHOW,
    }
  }
}

const sessionBindingCommands = [
  "session.rename",
  "session.timeline",
  "session.fork",
  "session.compact",
  "session.undo",
  "session.redo",
  "session.cost",
  "session.context",
  "session.rewind",
  "session.plan",
  "session.summary",
  "session.sidebar.toggle",
  "session.toggle.conceal",
  "session.toggle.timestamps",
  "session.toggle.thinking",
  "session.toggle.actions",
  "session.toggle.generic_tool_output",
  "session.first",
  "session.last",
  "session.messages_last_user",
  "session.message.next",
  "session.message.previous",
  "messages.copy",
  "session.copy",
  "session.export",
  "session.child.first",
  "session.parent",
  "session.child.next",
  "session.child.previous",
] as const

const sessionGlobalBindingCommands = [
  "session.page.up",
  "session.page.down",
  "session.line.up",
  "session.line.down",
  "session.half.page.up",
  "session.half.page.down",
] as const

const sessionGlobalUnfocusedBindingCommands = ["session.first", "session.last"] as const

const context = createContext<{
  width: number
  sessionID: string
  conceal: () => boolean
  thinkingMode: () => ThinkingMode
  showThinking: () => boolean
  showTimestamps: () => boolean
  showDetails: () => boolean
  showGenericToolOutput: () => boolean
  diffWrapMode: () => "word" | "none"
  providers: () => ReadonlyMap<string, Provider>
  sync: ReturnType<typeof useSync>
  tui: ReturnType<typeof useTuiConfig>
}>()

function use() {
  const ctx = useContext(context)
  if (!ctx) throw new Error("useContext must be used within a Session component")
  return ctx
}

export function Session() {
  const setEpilogue = useEpilogue()
  const clipboard = useClipboard()
  const writeExport = async (file: string, content: string) => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  const pluginRuntime = usePluginRuntime()
  const route = useRouteData("session")
  const { navigate } = useRoute()
  const sync = useSync()
  const event = useEvent()
  const project = useProject()
  const paths = useTuiPaths()
  const terminalEnvironment = useTuiTerminalEnvironment()
  const tuiConfig = useTuiConfig()
  const kv = useKV()
  const { theme } = useTheme()
  const promptRef = usePromptRef()
  const session = createMemo(() => sync.session.get(route.sessionID))
  const location = createMemo(() => {
    const current = session()
    return current ? { directory: current.directory, workspaceID: current.workspaceID } : undefined
  })

  createEffect(() => {
    const title = Locale.truncate(session()?.title ?? "", 50)
    setEpilogue(sessionEpilogue({ title, sessionID: session()?.id }))
  })
  onCleanup(() => setEpilogue())
  const children = createMemo(() => {
    const parentID = session()?.parentID ?? session()?.id
    return sync.data.session
      .filter((x) => x.parentID === parentID || x.id === parentID)
      .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  })
  const messages = createMemo(() => sync.data.message[route.sessionID] ?? [])
  const messagesBeforeRevert = () => {
    const messageID = session()?.revert?.messageID
    if (!messageID) return messages()
    const index = messages().findIndex((message) => message.id === messageID)
    return index === -1 ? messages() : messages().slice(0, index)
  }
  const foregroundTasks = createMemo(() =>
    sync.data.capabilities.experimentalBackgroundSubagents
      ? messages().flatMap((message) =>
          (sync.data.part[message.id] ?? []).filter(
            (part): part is ToolPart =>
              part.type === "tool" &&
              part.tool === "task" &&
              part.state.status === "running" &&
              part.state.metadata?.background !== true,
          ),
        )
      : [],
  )
  const permissions = createMemo(() => {
    if (session()?.parentID) return []
    return children().flatMap((x) => sync.data.permission[x.id] ?? [])
  })
  const questions = createMemo(() => {
    if (session()?.parentID) return []
    return children().flatMap((x) => sync.data.question[x.id] ?? [])
  })
  const visible = createMemo(() => !session()?.parentID && permissions().length === 0 && questions().length === 0)
  const disabled = createMemo(() => permissions().length > 0 || questions().length > 0)

  const pending = createMemo(() => {
    const completed = messages().findLastIndex((message) => message.role === "assistant" && message.time.completed)
    const pending = messages().findLastIndex(
      (message, index) => index > completed && message.role === "assistant" && !message.time.completed,
    )
    return pending === -1 ? undefined : pending
  })

  const lastAssistant = createMemo(() => {
    return messages().findLast((x) => x.role === "assistant")
  })

  const dimensions = useTerminalDimensions()
  const [sidebar, setSidebar] = kv.signal<"auto" | "hide">("sidebar", "auto")
  const [sidebarOpen, setSidebarOpen] = createSignal(false)
  const [conceal, setConceal] = createSignal(true)
  const thinking = useThinkingMode()
  const thinkingMode = thinking.mode
  const showThinking = createMemo(() => true)
  const [timestamps, setTimestamps] = kv.signal<"hide" | "show">("timestamps", "hide")
  const [showDetails, setShowDetails] = kv.signal("tool_details_visibility", true)
  const [showAssistantMetadata, _setShowAssistantMetadata] = kv.signal("assistant_metadata_visibility", true)
  const [diffWrapMode] = kv.signal<"word" | "none">("diff_wrap_mode", "word")
  const [_animationsEnabled, _setAnimationsEnabled] = kv.signal("animations_enabled", false)
  const [showGenericToolOutput, setShowGenericToolOutput] = kv.signal("generic_tool_output_visibility", false)

  const wide = createMemo(() => dimensions().width > 120)
  const sidebarVisible = createMemo(() => {
    if (session()?.parentID) return false
    if (sidebarOpen()) return true
    if (sidebar() === "auto" && wide()) return true
    return false
  })
  const showTimestamps = createMemo(() => timestamps() === "show")
  const contentWidth = createMemo(() => dimensions().width - (sidebarVisible() ? 42 : 0) - 4)
  const providers = createMemo(() => Model.index(sync.data.provider))

  const scrollAcceleration = createMemo(() => getScrollAcceleration(tuiConfig))
  const toast = useToast()
  const sdk = useSDK()
  const editor = useEditorContext()

  createEffect(() => {
    const sessionID = route.sessionID
    void (async () => {
      const previousWorkspace = untrack(() => project.workspace.current())
      const result = await sdk.client.session.get({ sessionID }, { throwOnError: true })
      if (!result.data) {
        toast.show({
          message: `未找到会话: ${sessionID}`,
          variant: "error",
          duration: 5000,
        })
        navigate({ type: "home" })
        return
      }

      if (result.data.workspaceID !== previousWorkspace) {
        project.workspace.set(result.data.workspaceID)

        // Sync all the data for this workspace. Note that this
        // workspace may not exist anymore which is why this is not
        // fatal. If it doesn't we still want to show the session
        // (which will be non-interactive)
        try {
          await sync.bootstrap({ fatal: false })
        } catch { /* 非致命：workspace 可能已删除，会话降级为不可交互 */ }
      }
      editor.reconnect(result.data.directory)
      await sync.session.sync(sessionID)
      if (route.sessionID === sessionID && scroll) scroll.scrollBy(100_000)
    })().catch((error) => {
      if (route.sessionID !== sessionID) return
      toast.show({
        message: errorMessage(error),
        variant: "error",
        duration: 5000,
      })
      navigate({ type: "home" })
    })
  })

  let lastSwitch: string | undefined = undefined
  // Session remounts on every session switch (keyed by sessionID); unsubscribe
  // so repeated navigation does not accumulate message.part.updated handlers.
  onCleanup(
    event.on("message.part.updated", (evt) => {
      const part = evt.properties.part
      if (part.type !== "tool") return
      if (part.sessionID !== route.sessionID) return
      if (part.state.status !== "completed") return
      if (part.id === lastSwitch) return

      if (part.tool === "plan_exit") {
        local.agent.set("build")
        lastSwitch = part.id
      } else if (part.tool === "plan_enter") {
        local.agent.set("plan")
        lastSwitch = part.id
      }
    }),
  )

  let seeded = false
  let scroll: ScrollBoxRenderable
  // 延迟一帧的滚动修正统一走这里：
  // - 路由卸载后不再执行（此前 5 处裸 setTimeout(..., 1) 无卸载闸门）；
  // - unref 掉定时器，不吊住进程退出。
  let sessionUnmounted = false
  const scheduleScrollFix = (fix: () => void) => {
    const timer = setTimeout(() => {
      if (sessionUnmounted) return
      fix()
    }, 1)
    ;(timer as { unref?: () => void }).unref?.()
  }
  onCleanup(() => {
    sessionUnmounted = true
  })
  let prompt: PromptRef | undefined
  const bind = (r: PromptRef | undefined) => {
    prompt = r
    promptRef.set(r)
    if (seeded || !route.prompt || !r) return
    seeded = true
    r.set(route.prompt)
  }
  const keymap = useGyccodeKeymap()
  const dialog = useDialog()
  const renderer = useRenderer()

  // 流式输出帧率对标 pi agent（16ms/60fps）：生成期间升到上限保证
  // delta 上屏节奏；空闲回落控制 CPU。帧率按终端能力分档（capability.ts）：
  // plain 终端（TERM=dumb / CI）贴 10fps，此前无论终端能力一律 60fps 属空转。
  // 会话规模维度（P2-2 收尾）：长会话每帧要重绘的内容更多，帧率必须让路。
  // 口径为「消息数 × 节点系数」——单条消息往往含正文/思维链/工具输出多个节点，
  // 故按 3 倍计，宁可早降档也不等 CPU 空转起来再降。
  //
  // 去抖（2026-10-11 抖动排查）：升档立即、降档延后（见 util/target-fps.ts）。
  // 直接写 targetFps 会随 pending() 在工具步骤边界翻转而 60↔30 横跳
  // （core/session/message-updater.ts:192-217 每步先将上一条 assistant 标记
  // completed 再建新消息），用户感知为「结果反馈时画面上下跳」。
  const RENDER_NODE_FACTOR = 3
  // 流式期帧率上限：rich 终端 60fps 高频重绘配合 scrollbox sticky-bottom 在 Windows 终端
  // 易产生可见闪烁；降至 30fps 仍足以流畅上屏，且降低每帧重绘开销。plain 终端
  // 原本上限 10fps 不受此影响（min(10,30)=10）。
  const STREAMING_MAX_FPS = 30
  // 帧率档位只随「规模档」变化，不随消息条数逐条变化。
  // 量化到 LARGE_SESSION_THRESHOLD 的倍数：scaleDownFps 按 floor(scale/TH) 取档，
  // 档内取整不改变取档结果。memo 必须返回**数值**而非新对象——Solid 的 memo 用
  // === 比较依赖，返回新对象会让下游帧率 effect 随每条消息重跑（等于没量化）。
  const renderScale = createMemo(() =>
    renderScaleFor(messages().length, RENDER_NODE_FACTOR, LARGE_SESSION_THRESHOLD),
  )
  // 流式态滞回：pending() 在工具步骤边界会瞬时翻转（core/session/message-updater.ts
  // 先把上一条 assistant 标记 completed、再建新消息），直接拿它驱动帧率会让
  // targetFps 在流式档与空闲档之间横跳——用户感知为「结果反馈时画面上下跳」。
  // 升档立即、降档需稳定 STREAMING_HOLD_MS。
  const STREAMING_HOLD_MS = 300
  const [streaming, setStreaming] = createSignal(false)
  const streamingState = createStreamingState({
    holdMs: STREAMING_HOLD_MS,
    onChange: (value) => setStreaming(value),
  })
  // 感知原始流式态（依赖 pending()，每步边界都会重跑，但只更新稳定器）
  createEffect(() => {
    streamingState.update(pending() !== undefined)
  })
  onCleanup(() => streamingState.dispose())
  const fpsController = createFpsController((fps) => {
    if (!renderer.isDestroyed) renderer.targetFps = fps
  })
  // 只依赖稳定流式态与规模档：稳定态不翻转，帧率就不横跳
  createEffect(() => {
    const isStreaming = streaming()
    if (renderer.isDestroyed) return
    const targetFps = sessionTargetFps(probeTerminal(), isStreaming, { scale: renderScale() })
    const capped = isStreaming ? Math.min(targetFps, STREAMING_MAX_FPS) : targetFps
    fpsController.request(capped, isStreaming)
  })
  onCleanup(() => {
    fpsController.dispose()
    if (!renderer.isDestroyed)
      renderer.targetFps = sessionTargetFps(probeTerminal(), false, { scale: renderScale() })
  })

  onCleanup(
    event.on("session.status", (evt) => {
      if (evt.properties.sessionID !== route.sessionID) return
      if (evt.properties.status.type !== "retry") return
      if (!evt.properties.status.action) return
      if (dialog.stack.length > 0) return

      const keys = goUpsellKeys(evt.properties.status.action)
      if (!keys) return

      const seen = kv.get(keys.lastSeenAt)
      if (typeof seen === "number" && Date.now() - seen < GO_UPSELL_WINDOW) return

      if (kv.get(keys.dontShow)) return

      void DialogRetryAction.show(dialog, evt.properties.status.action).then((dontShowAgain) => {
        if (dontShowAgain) kv.set(keys.dontShow, true)
        kv.set(keys.lastSeenAt, Date.now())
      })
    }),
  )

  // Helper: Find next visible message boundary in direction
  const findNextVisibleMessage = (direction: "next" | "prev"): string | null => {
    const children = scroll.getChildren()
    const messagesList = messages()
    const scrollTop = scroll.y

    // Get visible messages sorted by position, filtering for valid non-synthetic, non-ignored content
    const visibleMessages = children
      .filter((c) => {
        if (!c.id) return false
        const message = messagesList.find((m) => m.id === c.id)
        if (!message) return false

        // Check if message has valid non-synthetic, non-ignored text parts
        const parts = sync.data.part[message.id]
        if (!parts || !Array.isArray(parts)) return false

        return parts.some((part) => part && part.type === "text" && !part.synthetic && !part.ignored)
      })
      .sort((a, b) => a.y - b.y)

    if (visibleMessages.length === 0) return null

    if (direction === "next") {
      // Find first message below current position
      return visibleMessages.find((c) => c.y > scrollTop + 10)?.id ?? null
    }
    // Find last message above current position
    return [...visibleMessages].reverse().find((c) => c.y < scrollTop - 10)?.id ?? null
  }

  // Helper: Scroll to message in direction or fallback to page scroll
  const scrollToMessage = (direction: "next" | "prev", dialog: ReturnType<typeof useDialog>) => {
    const targetID = findNextVisibleMessage(direction)

    if (!targetID) {
      scroll.scrollBy(direction === "next" ? scroll.height : -scroll.height)
      dialog.clear()
      return
    }

    ensureVisible(targetID)
    // 展开触发重渲染/重布局，延时一帧再取 child 坐标；避免同帧双重 scrollBy 导致抖动
    scheduleScrollFix(() => {
      if (!scroll || scroll.isDestroyed) return
      const child = scroll.getChildren().find((c) => c.id === targetID)
      if (child) scroll.scrollTo(child.y)
      dialog.clear()
    })
  }

  function toBottom() {
    scheduleScrollFix(() => {
      if (!scroll || scroll.isDestroyed) return
      scroll.scrollTo(scroll.scrollHeight)
    })
  }

  const local = useLocal()

  function enterChild(sessionID: string) {
    navigate({
      type: "session",
      sessionID,
    })
    const status = sync.data.session_status[sessionID]
    if (status?.type === "retry") void DialogAlert.show(dialog, "重试错误", status.message)
  }

  function moveFirstChild() {
    if (children().length === 1) return
    const next = children().find((x) => !!x.parentID)
    if (next) enterChild(next.id)
  }

  function moveChild(direction: number) {
    if (children().length === 1) return

    const sessions = children().filter((x) => !!x.parentID)
    let next = sessions.findIndex((x) => x.id === session()?.id) - direction

    if (next >= sessions.length) next = 0
    if (next < 0) next = sessions.length - 1
    const target = sessions[next]
    if (target) enterChild(target.id)
  }

  function childSessionHandler(func: () => void) {
    return () => {
      if (!session()?.parentID || dialog.stack.length > 0) return
      func()
    }
  }

  // 提示注入：把预定义提示词写入输入框并立即提交（P2 辅助命令共用）
  const sendPrompt = (text: string) => {
    dialog.clear()
    prompt?.set({ input: text, parts: [] })
    prompt?.submit()
  }

  const sessionCommandList = createMemo(() => [
    {
      title: "重命名会话",
      value: "session.rename",
      category: "会话",
      slash: {
        name: "重命名",
        aliases: ["rename"],
      },
      run: () => {
        dialog.replace(() => <DialogSessionRename session={route.sessionID} />)
      },
    },
    {
      title: "跳转到消息",
      value: "session.timeline",
      category: "会话",
      slash: {
        name: "跳转",
        aliases: ["timeline"],
      },
      run: () => {
        dialog.replace(() => (
          <DialogTimeline
            onMove={(messageID) => {
              ensureVisible(messageID)
              scheduleScrollFix(() => {
                if (!scroll || scroll.isDestroyed) return
                const child = scroll.getChildren().find((child) => {
                  return child.id === messageID
                })
                if (child) scroll.scrollTo(child.y)
              })
            }}
            sessionID={route.sessionID}
            setPrompt={(promptInfo) => prompt?.set(promptInfo)}
          />
        ))
      },
    },
    {
      title: "分叉会话",
      value: "session.fork",
      category: "会话",
      slash: {
        name: "分叉",
        aliases: ["fork"],
      },
      run: () => {
        dialog.replace(() => (
          <DialogForkFromTimeline
            onMove={(messageID) => {
              if (!messageID) return
              ensureVisible(messageID)
              scheduleScrollFix(() => {
                if (!scroll || scroll.isDestroyed) return
                const child = scroll.getChildren().find((child) => {
                  return child.id === messageID
                })
                if (child) scroll.scrollTo(child.y)
              })
            }}
            sessionID={route.sessionID}
          />
        ))
      },
    },
    {
      title: "压缩会话",
      value: "session.compact",
      category: "会话",
      slash: {
        name: "压缩",
        aliases: ["summarize", "compact"],
      },
      run: () => {
        const selectedModel = local.model.current()
        if (!selectedModel) {
          toast.show({
            variant: "warning",
            message: "连接服务商以总结此会话",
            duration: 3000,
          })
          return
        }
        settled(
          sdk.client.session.summarize({
            sessionID: route.sessionID,
            modelID: selectedModel.modelID,
            providerID: selectedModel.providerID,
          }),
          "tui.session",
        )
        dialog.clear()
      },
    },
    {
      title: "撤销上一条消息",
      value: "session.undo",
      category: "会话",
      slash: {
        name: "撤销",
        aliases: ["undo"],
      },
      run: async () => {
        const status = sync.data.session_status?.[route.sessionID]
        if (status?.type !== "idle") await sdk.client.session.abort({ sessionID: route.sessionID }).catch(() => {
            // 撤销前的中断属最佳努力：失败不阻断撤销流程。
          })
        const message = messagesBeforeRevert().findLast((item) => item.role === "user")
        if (!message) return
        settled(
          sdk.client.session
            .revert({
              sessionID: route.sessionID,
              messageID: message.id,
            })
            .then(() => {
              toBottom()
            }),
          "tui.session",
        )
        const parts = sync.data.part[message.id] ?? []
        prompt?.set(
          parts.reduce(
            (agg, part) => {
              if (part.type === "text") {
                if (!part.synthetic) agg.input += part.text
              }
              if (part.type === "file") agg.parts.push(part)
              return agg
            },
            { input: "", parts: [] as PromptInfo["parts"] },
          ),
        )
        dialog.clear()
      },
    },
      {
        title: "重做",
        value: "session.redo",
        category: "会话",
        enabled: !!session()?.revert?.messageID,
        slash: {
          name: "重做",
          aliases: ["redo"],
        },
        run: () => {
          dialog.clear()
          const messageID = session()?.revert?.messageID
          if (!messageID) return
          const message = messages().find((x) => x.role === "user" && x.id > messageID)
          if (!message) {
            settled(
              sdk.client.session.unrevert({
                sessionID: route.sessionID,
              }),
              "tui.session",
            )
            prompt?.set({ input: "", parts: [] })
            return
          }
          settled(
            sdk.client.session.revert({
              sessionID: route.sessionID,
              messageID: message.id,
            }),
            "tui.session",
          )
        },
      },
      {
      title: "查看费用",
      value: "session.cost",
        category: "会话",
        slash: {
          name: "费用",
          aliases: ["cost"],
        },
        run: () => {
          dialog.replace(() => <DialogCost />)
        },
      },
      {
        title: "上下文详情",
        value: "session.context",
        category: "会话",
        slash: {
          name: "上下文",
          aliases: ["context"],
        },
        run: () => {
          dialog.replace(() => <DialogContextInfo />)
        },
      },
      {
        title: "回退到历史某点",
        value: "session.rewind",
        category: "会话",
        slash: {
          name: "回退",
          aliases: ["rewind"],
        },
        run: () => {
          dialog.replace(() => <DialogRewind />)
        },
      },
      {
        title: "计划模式",
        value: "session.plan",
        category: "会话",
        slash: {
          name: "计划",
          aliases: ["plan"],
        },
        run: () => {
          dialog.replace(() => <DialogPlan />)
        },
      },
      {
        title: "会话摘要",
        value: "session.summary",
        category: "会话",
        slash: {
          name: "摘要",
          aliases: ["summary"],
        },
        run: () => {
          dialog.replace(() => <DialogSummary />)
        },
      },
    {
      title: sidebarVisible() ? "隐藏侧边栏" : "显示侧边栏",
      value: "session.sidebar.toggle",
      category: "会话",
      run: () => {
        batch(() => {
          const isVisible = sidebarVisible()
          setSidebar(() => (isVisible ? ("hide" as const) : ("auto" as const)) as any)
          setSidebarOpen(!isVisible)
        })
        dialog.clear()
      },
    },
    {
      title: conceal() ? "关闭代码隐藏" : "开启代码隐藏",
      value: "session.toggle.conceal",
      category: "会话",
      run: () => {
        setConceal((prev) => !prev)
        dialog.clear()
      },
    },
    {
      title: showTimestamps() ? "隐藏时间戳" : "显示时间戳",
      value: "session.toggle.timestamps",
      category: "会话",
      slash: {
        name: "时间戳",
        aliases: ["toggle-timestamps", "timestamps"],
      },
      run: () => {
        ;(setTimestamps as any)((prev: any) => (prev === "show" ? ("hide" as const) : ("show" as const)))
        dialog.clear()
      },
    },
    {
      title: (() => {
        const next = nextThinkingMode(thinkingMode())
        if (next === "hide") return "折叠思考"
        return "展开思考"
      })(),
      value: "session.toggle.thinking",
      category: "会话",
      slash: {
        name: "思考",
        aliases: ["toggle-thinking", "thinking"],
      },
      run: () => {
        thinking.set(nextThinkingMode(thinkingMode()))
        dialog.clear()
      },
    },
    {
      title: showDetails() ? "隐藏工具详情" : "显示工具详情",
      value: "session.toggle.actions",
      category: "会话",
      run: () => {
        ;(setShowDetails as any)((prev: "show" | "hide") => (prev === "show" ? ("hide" as const) : ("show" as const)))
        dialog.clear()
      },
    },
    {
      title: showGenericToolOutput() ? "隐藏通用工具输出" : "显示通用工具输出",
      value: "session.toggle.generic_tool_output",
      category: "会话",
      run: () => {
        ;(setShowGenericToolOutput as any)((prev: "show" | "hide") => (prev === "show" ? ("hide" as const) : ("show" as const)))
        dialog.clear()
      },
    },
    {
      title: "上一页",
      value: "session.page.up",
      category: "会话",
      hidden: true,
      run: () => {
        scroll.scrollBy(-scroll.height / 2)
        dialog.clear()
      },
    },
    {
      title: "下一页",
      value: "session.page.down",
      category: "会话",
      hidden: true,
      run: () => {
        scroll.scrollBy(scroll.height / 2)
        dialog.clear()
      },
    },
    {
      title: "上移一行",
      value: "session.line.up",
      category: "会话",
      hidden: true,
      run: () => {
        scroll.scrollBy(-1)
        dialog.clear()
      },
    },
    {
      title: "下移一行",
      value: "session.line.down",
      category: "会话",
      hidden: true,
      run: () => {
        scroll.scrollBy(1)
        dialog.clear()
      },
    },
    {
      title: "上移半页",
      value: "session.half.page.up",
      category: "会话",
      hidden: true,
      run: () => {
        scroll.scrollBy(-scroll.height / 4)
        dialog.clear()
      },
    },
    {
      title: "下移半页",
      value: "session.half.page.down",
      category: "会话",
      hidden: true,
      run: () => {
        scroll.scrollBy(scroll.height / 4)
        dialog.clear()
      },
    },
    {
      title: "第一条消息",
      value: "session.first",
      category: "会话",
      hidden: true,
      run: () => {
        scroll.scrollTo(0)
        dialog.clear()
      },
    },
    {
      title: "最后一条消息",
      value: "session.last",
      category: "会话",
      hidden: true,
      run: () => {
        scroll.scrollTo(scroll.scrollHeight)
        dialog.clear()
      },
    },
    {
      title: "跳转到最后一条用户消息",
      value: "session.messages_last_user",
      category: "会话",
      hidden: true,
      run: () => {
        const messages = sync.data.message[route.sessionID]
        if (!messages || !messages.length) return

        // Find the most recent user message with non-ignored, non-synthetic text parts
        for (let i = messages.length - 1; i >= 0; i--) {
          const message = messages[i]
          if (!message || message.role !== "user") continue

          const parts = sync.data.part[message.id]
          if (!parts || !Array.isArray(parts)) continue

          const hasValidTextPart = parts.some(
            (part) => part && part.type === "text" && !part.synthetic && !part.ignored,
          )

          if (hasValidTextPart) {
            ensureVisible(message.id)
            scheduleScrollFix(() => {
              if (!scroll || scroll.isDestroyed) return
              const child = scroll.getChildren().find((child) => {
                return child.id === message.id
              })
              if (child) scroll.scrollTo(child.y)
            })
            break
          }
        }
      },
    },
    {
      title: "下一条消息",
      value: "session.message.next",
      category: "会话",
      hidden: true,
      run: () => scrollToMessage("next", dialog),
    },
    {
      title: "上一条消息",
      value: "session.message.previous",
      category: "会话",
      hidden: true,
      run: () => scrollToMessage("prev", dialog),
    },
    {
      title: "复制最后一条助手消息",
      value: "messages.copy",
      category: "会话",
      run: () => {
        const lastAssistantMessage = messagesBeforeRevert().findLast((message) => message.role === "assistant")
        if (!lastAssistantMessage) {
          toast.show({ message: "未找到助手消息", variant: "error" })
          dialog.clear()
          return
        }

        const parts = sync.data.part[lastAssistantMessage.id] ?? []
        const textParts = parts.filter((part) => part.type === "text")
        if (textParts.length === 0) {
          toast.show({ message: "在最近的助手消息中未找到文本部分", variant: "error" })
          dialog.clear()
          return
        }

        const text = textParts
          .map((part) => (part as { text: string }).text)
          .join("\n")
          .trim()
        if (!text) {
          toast.show({
            message: "最后一条助手消息中未找到文本内容",
            variant: "error",
          })
          dialog.clear()
          return
        }

        clipboard
          .write?.(text)
          .then(() => toast.show({ message: "消息已复制到剪贴板！", variant: "success" }))
          .catch(() => toast.show({ message: "复制到剪贴板失败", variant: "error" }))
        dialog.clear()
      },
    },
    {
      title: "复制会话记录",
      value: "session.copy",
      category: "会话",
      slash: {
        name: "复制",
        aliases: ["copy"],
      },
      run: async () => {
        try {
          const sessionData = session()
          if (!sessionData) return
          const sessionMessages = messages()
          const transcript = formatTranscript(
            sessionData,
            sessionMessages.map((msg) => ({ info: msg, parts: sync.data.part[msg.id] ?? [] })),
            {
              thinking: showThinking(),
              toolDetails: showDetails(),
              assistantMetadata: showAssistantMetadata(),
              providers: sync.data.provider,
            },
          )
          await clipboard.write?.(transcript)
          toast.show({ message: "会话记录已复制到剪贴板！", variant: "success" })
        } catch {
          toast.show({ message: "复制会话记录失败", variant: "error" })
        }
        dialog.clear()
      },
    },
    {
      title: "导出会话记录",
      value: "session.export",
      category: "会话",
      slash: {
        name: "导出",
        aliases: ["export"],
      },
      run: async () => {
        try {
          const sessionData = session()
          if (!sessionData) return
          const sessionMessages = messages()

          const defaultFilename = `session-${sessionData.id.slice(0, 8)}.md`

          const options = await DialogExportOptions.show(
            dialog,
            defaultFilename,
            showThinking(),
            showDetails(),
            showAssistantMetadata(),
            false,
          )

          if (options === null) return

          const transcript = formatTranscript(
            sessionData,
            sessionMessages.map((msg) => ({ info: msg, parts: sync.data.part[msg.id] ?? [] })),
            {
              thinking: options.thinking,
              toolDetails: options.toolDetails,
              assistantMetadata: options.assistantMetadata,
              providers: sync.data.provider,
            },
          )

          if (options.openWithoutSaving) {
            // Just open in editor without saving
            await openEditor({
              renderer,
              value: transcript,
              cwd:
                (project.instance.path().worktree === "/" ? undefined : project.instance.path().worktree) ||
                project.instance.directory() ||
                paths.cwd,
            })
          } else {
            const exportDir = paths.cwd
            const filename = options.filename.trim()
            const filepath = path.join(exportDir, filename)

            await writeExport(filepath, transcript)

            // Open with EDITOR if available
            const result = await openEditor({
              renderer,
              value: transcript,
              cwd:
                (project.instance.path().worktree === "/" ? undefined : project.instance.path().worktree) ||
                project.instance.directory() ||
                paths.cwd,
            })
            if (result !== undefined) {
              await writeExport(filepath, result)
            }

            toast.show({ message: `会话已导出至 ${filename}`, variant: "success" })
          }
        } catch {
          toast.show({ message: "导出会话失败", variant: "error" })
        }
        dialog.clear()
      },
    },
    {
      title: "后台子代理",
      value: "session.background",
      category: "会话",
      hidden: true,
      enabled: foregroundTasks().length > 0,
      run: () => {
        settled(
          sdk.client.experimental.session.background({
            sessionID: route.sessionID,
            workspace: project.workspace.current(),
          }),
          "tui.session",
        )
        dialog.clear()
      },
    },
    {
      title: "前往子会话",
      value: "session.child.first",
      category: "会话",
      hidden: true,
      run: () => {
        dialog.clear()
        moveFirstChild()
      },
    },
    {
      title: "返回父会话",
      value: "session.parent",
      category: "会话",
      hidden: true,
      enabled: !!session()?.parentID,
      run: childSessionHandler(() => {
        const parentID = session()?.parentID
        if (parentID) {
          navigate({
            type: "session",
            sessionID: parentID,
          })
        }
        dialog.clear()
      }),
    },
    {
      title: "下一个子会话",
      value: "session.child.next",
      category: "会话",
      hidden: true,
      enabled: !!session()?.parentID,
      run: childSessionHandler(() => {
        dialog.clear()
        moveChild(1)
      }),
    },
    {
      title: "上一个子会话",
      value: "session.child.previous",
      category: "会话",
      hidden: true,
      enabled: !!session()?.parentID,
      run: childSessionHandler(() => {
        dialog.clear()
        moveChild(-1)
      }),
    },
    {
      title: "添加工作目录",
      value: "session.add_dir",
      category: "工作区",
      slash: {
        name: "添加目录",
        aliases: ["add-dir"],
      },
      run: async () => {
        const value = await DialogPrompt.show(dialog, "Add Working Directory", {
          placeholder: "输入要加入会话工作范围的目录绝对路径",
        })
        if (!value || !value.trim()) return
        const directory = normalizePath(value.trim(), terminalEnvironment.platform)
        sendPrompt(`请将目录 ${directory} 加入本会话的工作范围：后续任务可读写其中的文件。若目录不存在请告知。`)
      },
    },
    {
      title: "环境信息",
      value: "session.env",
      category: "工作区",
      slash: {
        name: "环境",
        aliases: ["env"],
      },
      run: () => {
        dialog.replace(() => (
          <box paddingLeft={2} paddingRight={2} gap={1} paddingBottom={1}>
            <box flexDirection="row" justifyContent="space-between">
              <text attributes={TextAttributes.BOLD} fg={theme.text}>
                Env — 环境信息
              </text>
              <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
                esc
              </text>
            </box>
            <text fg={theme.textMuted}>版本：GycCode v{InstallationVersion}</text>
            <text fg={theme.textMuted}>
              平台：{process.platform}（{process.arch}）
            </text>
            <text fg={theme.textMuted}>运行时：{Runtime.runtimeLabel}</text>
            <text fg={theme.textMuted}>Working Directory: {paths.cwd}</text>
            <text fg={theme.textMuted}>会话目录：{session()?.directory ?? paths.cwd}</text>
          </box>
        ))
      },
    },
    {
      title: "输出风格",
      value: "session.output_style",
      category: "配置",
      slash: {
        name: "输出风格",
        aliases: ["output-style"],
      },
      run: () => {
        const styles = [
          { value: "default", title: "默认", description: "平衡简洁与完整" },
          { value: "concise", title: "简洁", description: "最少输出，只保留关键结论与代码" },
          { value: "verbose", title: "详细", description: "完整解释与推理过程" },
          { value: "tutorial", title: "教程式", description: "面向初学者逐步解释" },
        ]
        dialog.replace(() => (
          <DialogSelect
            title="选择输出风格"
            skipFilter={true}
            renderFilter={false}
            current={kv.get("output_style", "default")}
            options={styles.map((item) => ({
              ...item,
              onSelect(dlg) {
                kv.set("output_style", item.value)
                dlg.clear()
                if (item.value === "default") return
                const instruction: Record<string, string> = {
                  concise: "从现在起请保持简洁输出：直接给出结论与代码，省略客套与重复解释。",
                  verbose: "从现在起请保持详细输出：给出完整推理过程、备选方案与权衡说明。",
                  tutorial: "从现在起请以教程风格输出：逐步解释、标注关键概念，便于初学者跟随。",
                }
                sendPrompt(instruction[item.value] ?? "")
              },
            }))}
          />
        ))
      },
    },
    {
      title: "键绑定列表",
      value: "session.keybindings",
      category: "配置",
      slash: {
        name: "键绑定",
        aliases: ["keybindings"],
      },
      run: () => {
        const rows = Object.entries(TuiKeybind.Definitions)
          .map(([name, item]) => ({ name, key: String(item.default) }))
          .filter((row) => row.key !== "none" && row.key !== "false")
        dialog.setSize("large")
        dialog.replace(() => (
          <box paddingLeft={2} paddingRight={2} paddingBottom={1}>
            <box flexDirection="row" justifyContent="space-between">
              <text attributes={TextAttributes.BOLD} fg={theme.text}>
                Keybindings — 键绑定（{rows.length} 项）
              </text>
              <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
                esc
              </text>
            </box>
            <scrollbox flexGrow={1} minHeight={0}>
              <box flexDirection="column" gap={0}>
                <For each={rows}>
                  {(row) => (
                    <text fg={theme.textMuted} wrapMode="none">
                      <span style={{ fg: theme.text }}>{row.key}</span> — {row.name}
                    </text>
                  )}
                </For>
              </box>
            </scrollbox>
          </box>
        ))
      },
    },
    {
      title: "安全审查",
      value: "session.security_review",
      category: "工作流",
      slash: {
        name: "安全审查",
        aliases: ["security-review"],
      },
      run: () =>
        sendPrompt(
          "请对当前工作区进行安全审查：1) 硬编码凭据、密钥与敏感信息泄露；2) 注入类漏洞（命令注入、SQL 注入、路径穿越、XSS）；3) 不安全的依赖与过时加密用法；4) 权限与沙箱配置问题。输出按严重程度（P0/P1/P2）分级的问题清单，每项包含文件路径、行号与修复建议；无问题的类别明确标注通过。",
        ),
    },
    {
      title: "超级计划",
      value: "session.ultraplan",
      category: "工作流",
      slash: {
        name: "超级计划",
        aliases: ["ultraplan"],
      },
      run: () =>
        sendPrompt(
          "请进入超级计划模式：先全面探索代码库理解现状，再为接下来的任务制定详尽实施计划——包含目标拆解、分步方案（每步含验证方式）、风险点与回滚策略、依赖顺序。仅输出计划，待我确认后再执行。",
        ),
    },
    {
      title: "Bug 猎手",
      value: "session.bughunter",
      category: "工作流",
      slash: {
        name: "漏洞猎手",
        aliases: ["bughunter"],
      },
      run: () =>
        sendPrompt(
          "请化身 Bug 猎手审查当前工作区：主动寻找逻辑错误、边界条件缺陷、资源泄漏、并发竞态、错误处理缺失与类型安全问题。按 P0/P1/P2 输出问题清单（文件、行号、触发条件、修复建议），并指出你最怀疑的三个薄弱文件。",
        ),
    },
    {
      title: "改进洞察",
      value: "session.insights",
      category: "工作流",
      slash: {
        name: "洞察",
        aliases: ["insights"],
      },
      run: () =>
        sendPrompt(
          "请分析当前工作区并给出改进洞察：1) 架构层面（模块边界、依赖方向、数据流）；2) 代码质量（重复、复杂度、死代码）；3) 性能（启动开销、热路径）；4) 可测试性与可观测性。每项洞察附文件定位与可落地的改进建议，按投入产出比排序。",
        ),
    },
    {
      title: "顾问建议",
      value: "session.advisor",
      category: "工作流",
      slash: {
        name: "顾问",
        aliases: ["advisor"],
      },
      run: () =>
        sendPrompt("请作为技术顾问评估当前任务与代码现状：指出我可能忽略的风险、更优的技术选型、以及下一步最值得做的三件事，并说明理由与取舍。"),
    },
  ])

  const sessionCommands = createMemo(() =>
    sessionCommandList().map((command) => ({
      namespace: "palette",
      name: command.value,
      desc: "description" in command ? command.description : undefined,
      slashName: "slash" in command ? command.slash?.name : undefined,
      slashAliases: "slash" in command ? command.slash?.aliases : undefined,
      ...command,
    })),
  )

  useBindings(() => ({
    commands: sessionCommands(),
  }))

  useBindings(() => ({
    bindings: tuiConfig.keybinds.gather("session.global", sessionGlobalBindingCommands),
  }))

  useBindings(() => ({
    enabled: () => renderer.currentFocusedEditor === null,
    bindings: tuiConfig.keybinds.gather("session.global.unfocused", sessionGlobalUnfocusedBindingCommands),
  }))

  useBindings(() => ({
    mode: GYCCODE_BASE_MODE,
    bindings: tuiConfig.keybinds.gather("session", sessionBindingCommands),
  }))

  useBindings(() => ({
    mode: GYCCODE_BASE_MODE,
    enabled: foregroundTasks().length > 0,
    priority: 1,
    bindings: tuiConfig.keybinds.get("session.background"),
  }))

  const revertInfo = createMemo(() => session()?.revert)
  const revertMessageID = createMemo(() => revertInfo()?.messageID)
  const revertMessageIndex = createMemo(() => {
    const messageID = revertMessageID()
    if (!messageID) return -1
    return messages().findIndex((message) => message.id === messageID)
  })

  const revertDiffFiles = createMemo(() => getRevertDiffFiles(revertInfo()?.diff ?? ""))

  const revertRevertedMessages = createMemo(() => {
    const messageID = revertMessageID()
    if (!messageID) return []
    const index = revertMessageIndex()
    if (index === -1) return []
    return messages()
      .slice(index)
      .filter((message) => message.role === "user")
  })

  const revert = createMemo(() => {
    const info = revertInfo()
    if (!info) return
    if (!info.messageID) return
    return {
      messageID: info.messageID,
      reverted: revertRevertedMessages(),
      diff: info.diff,
      diffFiles: revertDiffFiles(),
    }
  })

  // snap to bottom when session changes
  createEffect(on(() => route.sessionID, toBottom))

  // ── 消息视口虚拟化（长会话内存根治）────────────────────────────────
  // 窗口计算纯逻辑提炼在 ./virtual-window.ts（含 17 项边界单测）：
  // - 尾部 40 条完整渲染（流式 pending 天然在窗口内）
  // - 更早消息渲染为单行摘要（无 markdown 子树，成本 ~1/50）
  // - 滚动接近顶部 / 点击顶部提示行 / 消息跳转目标在折叠区 → 自动展开
  // - 展开锚定消息 ID（而非绝对索引），revert/undo 改变列表时不错位
  // - 短会话（≤40 条）renderFrom 恒为 0：零折叠、零提示行、零轮询
  //   操作，行为与虚拟化前完全一致
  const [virtualState, setVirtualState] = createSignal<VirtualWindowState>(VIRTUAL_DEFAULT_STATE)
  const virtualRenderFrom = createMemo(() => virtualRenderFromFn(virtualState(), messages()))
  const isCollapsed = (index: number, id: string) => {
    // revert 区间（锚点提示 + 已撤回消息）强制完整渲染，保证撤回提示可见
    const rIdx = revertMessageIndex()
    if (rIdx !== -1 && index >= rIdx) return false
    if (id === revertMessageID()) return false
    return index < virtualRenderFrom()
  }
  const expandMore = () => {
    setVirtualState((s) => virtualExpandMore(s, messages()))
  }
  // 跳转目标在折叠区时先展开（含目标上方少量上下文），再由调用方滚动。
  // 展开触发 Solid 重渲染 + scrollbox 重布局，调用方需延时一帧再取 child.y。
  const ensureVisible = (messageID: string) => {
    setVirtualState((s) => virtualEnsureVisible(s, messages(), messageID))
  }
  const virtualAtBottom = () =>
    !scroll || scroll.isDestroyed || scroll.scrollHeight - scroll.y - scroll.height < 10
  // 新消息到达：贴底时回到默认尾部窗口（用户已回底部，历史无需保持展开）；
  // 挂着不看导致窗口超限时强制收回，防止内存无限增长
  createEffect(
    on(
      () => messages().length,
      (len, prev) => {
        if (prev === undefined || len <= prev) return
        setVirtualState((s) => virtualOnNewMessage(s, messages(), virtualAtBottom()))
      },
    ),
  )
  // 切换会话重置虚拟化状态（不同会话的消息 ID 无关联）
  createEffect(
    on(
      () => route.sessionID,
      () => {
        setVirtualState(VIRTUAL_DEFAULT_STATE)
      },
    ),
  )
  // 滚动接近顶部自动展开（1s 轮询：OpenTUI scrollbox 无滚动事件，只能轮询；
  // 单次属性读取开销可忽略，故取较宽松的 1s——展开是连续上滚触发的用户动作，
  // 500ms 与 1s 的体感差别不可察，但长会话下轮询次数直接减半）。
  // 短路：渲染器已销毁 / 未折叠（renderFrom=0）/ 未贴顶，任一命中即跳过。
  const virtualTopPoll = setInterval(() => {
    if (!scroll || scroll.isDestroyed) return
    if (virtualRenderFrom() === 0) return
    if (scroll.y > scroll.height) return
    expandMore()
  }, 1000)
  onCleanup(() => clearInterval(virtualTopPoll))

  return (
    <LocationProvider location={location()}>
      <context.Provider
        value={{
          get width() {
            return contentWidth()
          },
          sessionID: route.sessionID,
          conceal,
          thinkingMode,
          showThinking,
          showTimestamps,
          showDetails,
          showGenericToolOutput,
          diffWrapMode,
          providers,
          sync,
          tui: tuiConfig,
        }}
      >
        <box flexDirection="row" flexGrow={1} minHeight={0}>
          <box flexGrow={1} minHeight={0} paddingBottom={1} paddingLeft={2} paddingRight={2} gap={1}>
            <Show when={session()}>
              <scrollbox
                ref={(r) => (scroll = r)}
                verticalScrollbarOptions={{
                  visible: true,
                  paddingLeft: 1,
                  trackOptions: {
                    backgroundColor: theme.background,
                    foregroundColor: theme.borderActive,
                  },
                }}
                stickyScroll={true}
                stickyStart="bottom"
                flexGrow={1}
                scrollAcceleration={scrollAcceleration()}
              >
                <box height={1} />
                <Show when={virtualRenderFrom() > 0}>
                  <box flexShrink={0} marginTop={1} onMouseUp={expandMore}>
                    <text fg={theme.textMuted}>
                      ▲ 已折叠 {virtualRenderFrom()} 条更早消息（滚动到顶或点击此处展开）
                    </text>
                  </box>
                </Show>
                <For each={messages()}>
                  {(message, index) => (
                    <Switch>
                      <Match when={isCollapsed(index(), message.id)}>
                        <CollapsedMessage message={message} parts={sync.data.part[message.id] ?? []} />
                      </Match>
                      <Match when={message.id === revert()?.messageID}>
                        {(function () {
                          const redoShortcut = useCommandShortcut("session.redo")
                          const [hover, setHover] = createSignal(false)
                          const dialog = useDialog()

                          const handleUnrevert = async () => {
                            const confirmed = await DialogConfirm.show(
                              dialog,
                              "确认重做",
                              "确定要恢复已撤回的消息吗？",
                            )
                            if (confirmed) {
                              keymap.dispatchCommand("session.redo")
                            }
                          }

                          return (
                            <box
                              onMouseOver={() => setHover(true)}
                              onMouseOut={() => setHover(false)}
                              onMouseUp={handleUnrevert}
                              marginTop={1}
                              flexShrink={0}
                              border={["left"]}
                              customBorderChars={SplitBorder.customBorderChars}
                              borderColor={theme.backgroundPanel}
                            >
                              <box
                                paddingTop={1}
                                paddingBottom={1}
                                paddingLeft={2}
                                backgroundColor={hover() ? theme.backgroundElement : theme.backgroundPanel}
                              >
                                <text fg={theme.textMuted}>{revert()!.reverted.length} 条消息已撤回</text>
                                <text fg={theme.textMuted}>
                                  <span style={{ fg: theme.text }}>{redoShortcut()}</span> 或 /redo 恢复
                                </text>
                                <Show when={revert()!.diffFiles?.length}>
                                  <box marginTop={1}>
                                    <For each={revert()!.diffFiles}>
                                      {(file) => (
                                        <text fg={theme.text}>
                                          {file.filename}
                                          <Show when={file.additions > 0}>
                                            <span style={{ fg: theme.diffAdded }}> +{file.additions}</span>
                                          </Show>
                                          <Show when={file.deletions > 0}>
                                            <span style={{ fg: theme.diffRemoved }}> -{file.deletions}</span>
                                          </Show>
                                        </text>
                                      )}
                                    </For>
                                  </box>
                                </Show>
                              </box>
                            </box>
                          )
                        })()}
                      </Match>
                      <Match
                        when={revert()?.messageID && revertMessageIndex() !== -1 && index() >= revertMessageIndex()}
                      >
                        <></>
                      </Match>
                      <Match when={message.role === "user"}>
                        <UserMessage
                          index={index()}
                          onMouseUp={() => {
                            if (renderer.getSelection()?.getSelectedText()) return
                            dialog.replace(() => (
                              <DialogMessage
                                messageID={message.id}
                                sessionID={route.sessionID}
                                setPrompt={(promptInfo) => prompt?.set(promptInfo)}
                              />
                            ))
                          }}
                          message={message as UserMessage}
                          parts={sync.data.part[message.id] ?? []}
                          pending={pending()}
                        />
                      </Match>
                      <Match when={message.role === "assistant"}>
                        <AssistantMessage
                          last={lastAssistant()?.id === message.id}
                          message={message as AssistantMessage}
                          parts={sync.data.part[message.id] ?? []}
                        />
                      </Match>
                    </Switch>
                  )}
                </For>
              </scrollbox>
              <box flexShrink={0}>
                <Show when={permissions()[0]}>
                  {(request) => (
                    <PermissionPrompt
                      request={request()}
                      directory={sync.session.get(request().sessionID)?.directory}
                    />
                  )}
                </Show>
                <Show when={permissions().length === 0 ? questions()[0] : undefined}>
                  {(request) => (
                    <QuestionPrompt
                      request={request()}
                      directory={sync.session.get(request().sessionID)?.directory}
                    />
                  )}
                </Show>
                <Show when={session()?.parentID}>
                  <SubagentFooter />
                </Show>
                <Show when={visible()}>
                  <pluginRuntime.Slot
                    name="session_prompt"
                    mode="replace"
                    session_id={route.sessionID}
                    visible={visible()}
                    disabled={disabled()}
                    on_submit={toBottom}
                    ref={bind}
                  >
                    <Prompt
                      visible={visible()}
                      ref={bind}
                      disabled={disabled()}
                      onSubmit={() => {
                        toBottom()
                      }}
                      sessionID={route.sessionID}
                      right={<pluginRuntime.Slot name="session_prompt_right" session_id={route.sessionID} />}
                    />
                    <NextStepHint sessionID={route.sessionID} />
                  </pluginRuntime.Slot>
                </Show>
              </box>
            </Show>
            <Toast />
          </box>
          <Show when={sidebarVisible()}>
            <Switch>
              <Match when={wide()}>
                <Sidebar sessionID={route.sessionID} />
              </Match>
              <Match when={!wide()}>
                <box
                  position="absolute"
                  top={0}
                  left={0}
                  right={0}
                  bottom={0}
                  alignItems="flex-end"
                  backgroundColor={RGBA.fromInts(0, 0, 0, 70)}
                >
                  <Sidebar sessionID={route.sessionID} />
                </box>
              </Match>
            </Switch>
          </Show>
        </box>
      </context.Provider>
    </LocationProvider>
  )
}

// 折叠消息的单行摘要（视口虚拟化）：无 markdown/tree-sitter 子树，渲染成本
// 约为完整消息的 1/50。box 带 id 以保持消息跳转导航（findNextVisibleMessage
// 与 timeline/fork 跳转依赖 scroll.getChildren() 的 id）可用。
function CollapsedMessage(props: { message: { id: string; role: string }; parts: Part[] }) {
  const { theme } = useTheme()
  const summary = createMemo(() => {
    const text = (props.parts.find((p): p is TextPart => p.type === "text" && !p.synthetic) ?? { text: "" }).text.trim()
    const raw = text ? stripAnsi(text).replace(/\s+/g, " ").slice(0, 90) : ""
    return raw || (props.message.role === "user" ? "用户消息" : "助手消息")
  })
  const role = props.message.role === "user" ? "你" : "助手"
  return (
    <box id={props.message.id} flexShrink={0} marginTop={1} paddingLeft={1}>
      <text fg={theme.textMuted}>
        · {role} · {summary()}
      </text>
    </box>
  )
}

function UserMessage(props: {
  message: UserMessage
  parts: Part[]
  onMouseUp: () => void
  index: number
  pending?: number
}) {
  const ctx = use()
  const local = useLocal()
  const text = createMemo(() => {
    const texts = props.parts
      .map((x) => {
        if (x.type === "text" && !x.synthetic) {
          return x.text
        }
        return null
      })
      .filter(Boolean)
    return texts.join("\n\n")
  })
  const files = createMemo(() => props.parts.flatMap((x) => (x.type === "file" ? [x] : [])))
  const { theme } = useTheme()
  const [hover, setHover] = createSignal(false)
  const queued = createMemo(() => props.pending !== undefined && props.index > props.pending)
  const color = createMemo(() => local.agent.color(props.message.agent))
  const queuedFg = createMemo(() => selectedForeground(theme, color()))
  const metadataVisible = createMemo(() => queued() || ctx.showTimestamps())

  const compaction = createMemo(() => props.parts.find((x) => x.type === "compaction"))

  return (
    <>
      <Show when={text()}>
        <box
          id={props.message.id}
          ref={(el: BoxRenderable) => alwaysSeparate.add(el)}
          border={["left"]}
          borderColor={color()}
          customBorderChars={SplitBorder.customBorderChars}
          marginTop={props.index === 0 ? 0 : 1}
        >
          <box
            onMouseOver={() => {
              setHover(true)
            }}
            onMouseOut={() => {
              setHover(false)
            }}
            onMouseUp={props.onMouseUp}
            paddingTop={1}
            paddingBottom={1}
            paddingLeft={2}
            backgroundColor={hover() ? theme.backgroundElement : theme.backgroundPanel}
            flexShrink={0}
          >
            <text fg={theme.text}>{text()}</text>
            <Show when={files().length}>
              <box flexDirection="row" paddingBottom={metadataVisible() ? 1 : 0} paddingTop={1} gap={1} flexWrap="wrap">
                <For each={files()}>
                  {(file) => {
                    const directory = file.mime === "application/x-directory"
                    return (
                      <text fg={theme.text}>
                        <span style={{ bg: theme.secondary, fg: theme.background }}>
                          {directory ? " 目录 " : " 文件 "}
                        </span>
                        <span style={{ bg: theme.backgroundElement, fg: theme.textMuted }}> {file.filename} </span>
                      </text>
                    )
                  }}
                </For>
              </box>
            </Show>
            <Show
              when={queued()}
              fallback={
                <Show when={ctx.showTimestamps()}>
                  <text fg={theme.textMuted}>
                    <span style={{ fg: theme.textMuted }}>
                      {Locale.todayTimeOrDateTime(props.message.time.created)}
                    </span>
                  </text>
                </Show>
              }
            >
              <text fg={theme.textMuted}>
                <span style={{ bg: color(), fg: queuedFg(), bold: true }}> 排队中 </span>
              </text>
            </Show>
          </box>
        </box>
      </Show>
      <Show when={compaction()}>
        <box
          marginTop={1}
          border={["top"]}
          title=" 压缩 "
          titleAlignment="center"
          borderColor={theme.borderActive}
        />
      </Show>
    </>
  )
}

function AssistantMessage(props: { message: AssistantMessage; parts: Part[]; last: boolean }) {
  const ctx = use()
  const local = useLocal()
  const { theme } = useTheme()
  const sync = useSync()
  const messages = createMemo(() => sync.data.message[props.message.sessionID] ?? [])
  const model = createMemo(() => Model.name(ctx.providers(), props.message.providerID, props.message.modelID))

  const final = createMemo(() => {
    return props.message.finish && !["tool-calls", "unknown"].includes(props.message.finish)
  })

  const duration = createMemo(() => {
    if (!final()) return 0
    if (!props.message.time.completed) return 0
    const user = messages().find((x) => x.role === "user" && x.id === props.message.parentID)
    if (!user || !user.time) return 0
    return props.message.time.completed - user.time.created
  })

  const childShortcut = useCommandShortcut("session.child.first")
  const backgroundShortcut = useCommandShortcut("session.background")

  return (
    <>
      <For each={props.parts}>
        {(part, index) => {
          const last = () => index() === props.parts.length - 1
          // 显式按判别字段收窄，替代 Dynamic + `part as any`：每个分支内
          // part 被 TypeScript 收窄为具体类型，拼错分支或访问错误字段会在编译期暴露。
          if (part.type === "text") {
            return <TextPart last={last()} part={part} message={props.message} />
          }
          if (part.type === "tool") {
            return <ToolPart last={last()} part={part} message={props.message} />
          }
          if (part.type === "reasoning") {
            return <ReasoningPart last={last()} part={part} message={props.message} />
          }
          // 其余 part 类型（file/subtask/snapshot 等）原由 PART_MAPPING 查不到而跳过
          return null
        }}
      </For>
      <Show when={props.parts.some((x) => x.type === "tool" && x.tool === "task")}>
        <box paddingTop={1} paddingLeft={3}>
          <text fg={theme.text}>
            {childShortcut()}
            <span style={{ fg: theme.textMuted }}> 查看子代理</span>
            <Show
              when={
                sync.data.capabilities.experimentalBackgroundSubagents &&
                props.parts.some(
                  (x) =>
                    x.type === "tool" &&
                    x.tool === "task" &&
                    x.state.status === "running" &&
                    x.state.metadata?.background !== true,
                )
              }
            >
              <span style={{ fg: theme.textMuted }}> · </span>
              {backgroundShortcut()}
              <span style={{ fg: theme.textMuted }}> 后台</span>
            </Show>
          </text>
        </box>
      </Show>
      <Show when={props.message.error && props.message.error.name !== "MessageAbortedError"}>
        <box
          ref={(el: BoxRenderable) => alwaysSeparate.add(el)}
          border={["left"]}
          paddingTop={1}
          paddingBottom={1}
          paddingLeft={2}
          marginTop={1}
          backgroundColor={theme.backgroundPanel}
          customBorderChars={SplitBorder.customBorderChars}
          borderColor={theme.error}
        >
          <text fg={theme.textMuted}>{errorMessage(props.message.error)}</text>
        </box>
      </Show>
      <Switch>
        <Match when={props.last || final() || props.message.error?.name === "MessageAbortedError"}>
          <box ref={(el: BoxRenderable) => alwaysSeparate.add(el)} paddingLeft={3}>
            <text marginTop={1}>
              <span
                style={{
                  fg:
                    props.message.error?.name === "MessageAbortedError"
                      ? theme.textMuted
                      : local.agent.color(props.message.agent),
                }}
              >
                ▣{" "}
              </span>{" "}
              <span style={{ fg: theme.text }}>{Locale.titlecase(props.message.mode)}</span>
              <span style={{ fg: theme.textMuted }}> · {model()}</span>
              <Show when={duration()}>
                <span style={{ fg: theme.textMuted }}> · {Locale.duration(duration())}</span>
              </Show>
              <Show when={props.message.error?.name === "MessageAbortedError"}>
                <span style={{ fg: theme.textMuted }}> · Interrupted</span>
              </Show>
            </text>
          </box>
        </Match>
      </Switch>
    </>
  )
}

const INLINE_TOOL_ICON_WIDTH = 2

function ReasoningPart(props: { last: boolean; part: ReasoningPart; message: AssistantMessage }) {
  const { theme } = useTheme()
  const ctx = use()
  // Collapsed by default in hide mode: a single line throughout, so the
  // layout never shifts. Click to open the full markdown block, click to close.
  const [expanded, setExpanded] = createSignal(false)

  const content = createMemo(() => {
    // OpenRouter encrypts some reasoning blocks; drop the placeholder.
    return props.part.text.replace("[REDACTED]", "").trim()
  })
  // Reasoning is finalized when the server sets `time.end` (see processor.ts).
  // Flips independently of the parent message completing.
  const isDone = createMemo(() => props.part.time.end !== undefined)
  const inMinimal = createMemo(() => ctx.thinkingMode() === "hide")
  const duration = createMemo(() => {
    const end = props.part.time.end
    return end === undefined ? 0 : Math.max(0, end - props.part.time.start)
  })
  const summary = createMemo(() => reasoningSummary(content()))
  const syntax = createSyntaxStyleMemo((owner) => generateSubtleSyntax(theme, undefined, owner))

  const toggle = () => {
    if (!inMinimal()) return
    setExpanded((prev) => !prev)
  }

  return (
    <Show when={content()}>
      <box
        ref={(el: BoxRenderable) => alwaysSeparate.add(el)}
        paddingLeft={3}
        marginTop={1}
        flexDirection="column"
        flexShrink={0}
      >
        <box onMouseUp={toggle}>
          <ReasoningHeader
            toggleable={inMinimal()}
            open={!inMinimal() || expanded()}
            done={isDone()}
            title={summary().title}
            duration={isDone() ? Locale.duration(duration()) : undefined}
          />
        </box>
        <Show when={(!inMinimal() || expanded()) && summary().body}>
          <box paddingLeft={inMinimal() ? 2 : 0} marginTop={1}>
            <LimitedContent
              text={summary().body}
              cols={ctx.width}
              plainColor={theme.textMuted}
              rich={(text) => (
                <code
                  filetype="markdown"
                  drawUnstyledText={false}
                  streaming={true}
                  syntaxStyle={syntax()}
                  content={text}
                  conceal={ctx.conceal()}
                  fg={theme.textMuted}
                />
              )}
              plain={(text) => (
                <text fg={theme.textMuted} wrapMode="word">
                  {text}
                </text>
              )}
            />
          </box>
        </Show>
      </box>
    </Show>
  )
}

function ReasoningHeader(props: {
  toggleable: boolean
  open: boolean
  done: boolean
  title: string | null
  duration?: string
}) {
  const { theme } = useTheme()
  const fg = () =>
    props.open
      ? RGBA.fromValues(theme.warning.r, theme.warning.g, theme.warning.b, theme.thinkingOpacity)
      : theme.warning

  return (
    <Switch>
      <Match when={!props.done}>
        <box flexDirection="row">
          <Spinner color={fg()}>{props.title ? "思考中：" + props.title : "思考中"}</Spinner>
        </box>
      </Match>
      <Match when={true}>
        <text fg={fg()} wrapMode="none">
          <Show when={props.toggleable}>
            <span>{props.open ? "- " : "+ "}</span>
          </Show>
          <span>思考</span>
          <Show when={props.title || props.duration}>
            <span>: </span>
          </Show>
          <Show when={props.title}>
            <span>{props.title}</span>
          </Show>
          <Show when={props.duration}>
            <span>
              {props.title ? " · " : ""}
              {props.duration}
            </span>
          </Show>
        </text>
      </Match>
    </Switch>
  )
}

function TextPart(props: { last: boolean; part: TextPart; message: AssistantMessage }) {
  const ctx = use()
  const { theme, syntax } = useTheme()
  return (
    <Show when={props.part.text.trim()}>
      <box ref={(el: BoxRenderable) => alwaysSeparate.add(el)} paddingLeft={3} marginTop={1} flexShrink={0}>
        <LimitedContent
          text={props.part.text.trim()}
          cols={ctx.width}
          plainColor={theme.textMuted}
          rich={(text) => (
            <markdown
              {...({
                syntaxStyle: syntax(),
                streaming: true,
                internalBlockMode: "top-level",
                content: text,
                tableOptions: { style: "grid" },
                conceal: ctx.conceal(),
                fg: theme.markdownText,
                bg: theme.background,
              } as any)}
            />
          )}
          plain={(text) => (
            <text fg={theme.markdownText} bg={theme.background} wrapMode="word">
              {text}
            </text>
          )}
        />
      </box>
    </Show>
  )
}

// Pending messages moved to individual tool pending functions

function ToolPart(props: { last: boolean; part: ToolPart; message: AssistantMessage }) {
  const ctx = use()
  const display = createMemo(() => toolDisplay(props.part.tool))

  // Hide tool if showDetails is false and tool completed successfully
  const shouldHide = createMemo(() => {
    if (ctx.showDetails()) return false
    if (props.part.state.status !== "completed") return false
    return true
  })

  const toolprops = {
    get metadata() {
      return props.part.state.status === "pending" ? {} : (props.part.state.metadata ?? {})
    },
    get input() {
      return props.part.state.input ?? {}
    },
    get output() {
      return props.part.state.status === "completed" ? props.part.state.output : undefined
    },
    get tool() {
      return props.part.tool
    },
    get part() {
      return props.part
    },
  }

  return (
    <Show when={!shouldHide()}>
      <Switch>
        <Match when={display() === "bash"}>
          <Shell {...toolprops} />
        </Match>
        <Match when={display() === "glob"}>
          <Glob {...toolprops} />
        </Match>
        <Match when={display() === "read"}>
          <Read {...toolprops} />
        </Match>
        <Match when={display() === "grep"}>
          <Grep {...toolprops} />
        </Match>
        <Match when={display() === "webfetch"}>
          <WebFetch {...toolprops} />
        </Match>
        <Match when={display() === "websearch"}>
          <WebSearch {...toolprops} />
        </Match>
        <Match when={display() === "write"}>
          <Write {...toolprops} />
        </Match>
        <Match when={display() === "edit"}>
          <Edit {...toolprops} />
        </Match>
        <Match when={display() === "task"}>
          <Task {...toolprops} />
        </Match>
        <Match when={display() === "execute"}>
          <Execute {...toolprops} />
        </Match>
        <Match when={display() === "apply_patch"}>
          <ApplyPatch {...toolprops} />
        </Match>
        <Match when={display() === "todowrite"}>
          <TodoWrite {...toolprops} />
        </Match>
        <Match when={display() === "question"}>
          <Question {...toolprops} />
        </Match>
        <Match when={display() === "skill"}>
          <Skill {...toolprops} />
        </Match>
        <Match when={true}>
          <GenericTool {...toolprops} />
        </Match>
      </Switch>
    </Show>
  )
}

type ToolProps = {
  input: Record<string, unknown>
  metadata: Record<string, unknown>
  tool: string
  output?: string
  part: ToolPart
}
function GenericTool(props: ToolProps) {
  const { theme } = useTheme()
  const ctx = use()
  const output = createMemo(() => props.output?.trim() ?? "")
  const [expanded, setExpanded] = createSignal(false)
  const maxLines = 3
  const maxChars = createMemo(() => maxLines * Math.max(20, ctx.width - 6))
  const collapsed = createMemo(() => collapseToolOutput(output(), maxLines, maxChars()))
  const limited = createMemo(() => {
    if (expanded() || !collapsed().overflow) return output()
    return collapsed().output
  })

  return (
    <Show
      when={props.output && ctx.showGenericToolOutput()}
      fallback={
        <InlineTool icon="⚙" pending="正在写入命令…" complete={true} part={props.part}>
          {props.tool} {input(props.input)}
        </InlineTool>
      }
    >
      <BlockTool
        title={`# ${props.tool} ${input(props.input)}`}
        part={props.part}
        onClick={collapsed().overflow ? () => setExpanded((prev) => !prev) : undefined}
      >
        <box gap={1}>
          <text fg={theme.text}>{limited()}</text>
          <Show when={collapsed().overflow}>
            <text fg={theme.textMuted}>{expanded() ? "点击折叠" : "点击展开"}</text>
          </Show>
        </box>
      </BlockTool>
    </Show>
  )
}

function InlineTool(props: {
  icon: string
  iconColor?: RGBA
  color?: RGBA
  complete: unknown
  pending: string
  failure?: string
  spinner?: boolean
  separate?: boolean
  children: JSX.Element
  part: ToolPart
  onClick?: () => void
}) {
  const { theme } = useTheme()
  const ctx = use()
  const sync = useSync()
  const renderer = useRenderer()
  const [hover, setHover] = createSignal(false)
  const [errorExpanded, setErrorExpanded] = createSignal(false)

  const permission = createMemo(() => {
    const callID = sync.data.permission[ctx.sessionID]?.at(0)?.tool?.callID
    if (!callID) return false
    return callID === props.part.callID
  })

  const error = createMemo(() => (props.part.state.status === "error" ? props.part.state.error : undefined))

  const denied = createMemo(
    () =>
      error()?.includes("QuestionRejectedError") ||
      error()?.includes("rejected permission") ||
      error()?.includes("specified a rule") ||
      error()?.includes("user dismissed"),
  )

  const failed = createMemo(() => Boolean(error() && !denied()))
  const clickable = createMemo(() => Boolean(props.onClick || failed()))
  const fg = createMemo(() => {
    if (props.color) return props.color
    if (permission()) return theme.warning
    if (failed()) return theme.error
    if (hover() && props.onClick) return theme.text
    if (props.complete) return theme.textMuted
    return theme.text
  })

  return (
    <InlineToolRow
      icon={props.icon}
      iconColor={props.iconColor}
      color={fg()}
      errorColor={theme.error}
      failed={failed()}
      denied={Boolean(denied())}
      error={error()}
      errorExpanded={errorExpanded()}
      complete={props.complete}
      pending={props.pending}
      failure={props.failure}
      spinner={props.spinner}
      separate={props.separate}
      onMouseOver={() => clickable() && setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={() => {
        if (renderer.getSelection()?.getSelectedText()) return
        if (failed()) {
          setErrorExpanded((value) => !value)
          return
        }
        props.onClick?.()
      }}
    >
      {props.children}
    </InlineToolRow>
  )
}

export function InlineToolRow(props: {
  icon: string
  iconColor?: RGBA
  color?: RGBA
  errorColor?: RGBA
  failed?: boolean
  denied?: boolean
  error?: string
  errorExpanded?: boolean
  complete: unknown
  pending: string
  failure?: string
  spinner?: boolean
  separate?: boolean
  children: JSX.Element
  onMouseOver?: () => void
  onMouseOut?: () => void
  onMouseUp?: () => void
}) {
  return (
    <box
      paddingLeft={3}
      onMouseOver={props.onMouseOver}
      onMouseOut={props.onMouseOut}
      onMouseUp={props.onMouseUp}
      ref={(el: BoxRenderable) => {
        if (props.separate) alwaysSeparate.add(el)
        setPreLayoutSiblingMargin(el, (previous) => {
          return props.separate ||
            (previous instanceof BoxRenderable && (previous.height > 1 || alwaysSeparate.has(previous)))
            ? 1
            : 0
        })
      }}
    >
      <Switch>
        <Match when={props.spinner}>
          <Spinner color={props.color} children={props.children} />
        </Match>
        <Match when={true}>
          <Show
            fallback={
              <text
                paddingLeft={3}
                fg={props.color}
                attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
              >
                ~ {props.pending}
              </text>
            }
            when={props.complete || props.failed}
          >
            <box flexDirection="row">
              <text
                width={INLINE_TOOL_ICON_WIDTH}
                fg={props.failed ? props.errorColor : (props.iconColor ?? props.color)}
                attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
              >
                {props.icon}
              </text>
              <text
                flexGrow={1}
                fg={props.failed ? props.errorColor : props.color}
                attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
              >
                {props.failed && !props.complete ? (props.failure ?? props.children) : props.children}
              </text>
            </box>
          </Show>
        </Match>
      </Switch>
      <Show when={props.failed && props.errorExpanded}>
        <box paddingLeft={INLINE_TOOL_ICON_WIDTH}>
          <text fg={props.errorColor}>{props.error}</text>
        </box>
      </Show>
    </box>
  )
}

function BlockTool(props: {
  title?: string
  children: JSX.Element
  onClick?: () => void
  part?: ToolPart
  spinner?: boolean
}) {
  const { theme } = useTheme()
  const renderer = useRenderer()
  const [hover, setHover] = createSignal(false)
  const error = createMemo(() => (props.part?.state.status === "error" ? props.part.state.error : undefined))
  return (
    <box
      ref={(el: BoxRenderable) => alwaysSeparate.add(el)}
      border={["left"]}
      paddingTop={1}
      paddingBottom={1}
      paddingLeft={2}
      marginTop={1}
      gap={1}
      backgroundColor={hover() ? theme.backgroundMenu : theme.backgroundPanel}
      customBorderChars={SplitBorder.customBorderChars}
      borderColor={theme.background}
      onMouseOver={() => props.onClick && setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={() => {
        if (renderer.getSelection()?.getSelectedText()) return
        props.onClick?.()
      }}
    >
      <Show when={props.title}>
        {(title) => (
          <Show
            when={props.spinner}
            fallback={
              <text paddingLeft={3} fg={theme.textMuted}>
                {title()}
              </text>
            }
          >
            <Spinner color={theme.textMuted}>{title().replace(/^# /, "")}</Spinner>
          </Show>
        )}
      </Show>
      {props.children}
      <Show when={error()}>
        <text fg={theme.error}>{error()}</text>
      </Show>
    </box>
  )
}

function Shell(props: ToolProps) {
  const { theme } = useTheme()
  const pathFormatter = usePathFormatter()
  const ctx = use()
  const isRunning = createMemo(() => props.part.state.status === "running")
  const output = createMemo(() => stripAnsi(stringValue(props.metadata.output)?.trim() ?? ""))
  const [expanded, setExpanded] = createSignal(false)
  const maxLines = 10
  const maxChars = createMemo(() => maxLines * Math.max(20, ctx.width - 6))
  const collapsed = createMemo(() => collapseToolOutput(output(), maxLines, maxChars()))
  const limited = createMemo(() => {
    if (expanded() || !collapsed().overflow) return output()
    return collapsed().output
  })

  const workdirDisplay = createMemo(() => {
    const workdir = stringValue(props.input.workdir)
    if (!workdir || workdir === ".") return undefined
    const formatted = pathFormatter.format(workdir)
    if (formatted === ".") return undefined
    return formatted
  })

  const title = createMemo(() => {
    const wd = workdirDisplay()
    if (!wd) return
    return `# Running in ${wd}`
  })

  return (
    <Switch>
      <Match when={stringValue(props.metadata.output) !== undefined}>
        <BlockTool
          title={title()}
          part={props.part}
          onClick={collapsed().overflow ? () => setExpanded((prev) => !prev) : undefined}
        >
          <box gap={1}>
            <Show when={isRunning()} fallback={<text fg={theme.text}>$ {stringValue(props.input.command)}</text>}>
              <Spinner color={theme.text}>{stringValue(props.input.command)}</Spinner>
            </Show>
            <Show when={output()}>
              <text fg={theme.text}>{limited()}</text>
            </Show>
            <Show when={collapsed().overflow}>
              <text fg={theme.textMuted}>{expanded() ? "点击折叠" : "点击展开"}</text>
            </Show>
          </box>
        </BlockTool>
      </Match>
      <Match when={true}>
        <InlineTool icon="$" pending="正在写入命令…" complete={stringValue(props.input.command)} part={props.part}>
          {stringValue(props.input.command)}
        </InlineTool>
      </Match>
    </Switch>
  )
}

function Write(props: ToolProps) {
  const ctx = use()
  const { theme, syntax } = useTheme()
  const pathFormatter = usePathFormatter()
  const code = createMemo(() => {
    return stringValue(props.input.content) ?? ""
  })

  return (
    <Switch>
      <Match when={props.metadata.diagnostics !== undefined}>
        <BlockTool title={"# Wrote " + pathFormatter.format(stringValue(props.input.filePath))} part={props.part}>
          <line_number fg={theme.textMuted} minWidth={3} paddingRight={1}>
            {/* 写文件的内容可以任意大，直接进 <code> 会按行创建原生句柄，
                必须过 LimitedContent 的行数/字节上限与句柄预算闸门。 */}
            <LimitedContent
              text={code()}
              cols={ctx.width}
              plainColor={theme.textMuted}
              rich={(text) => (
                <code
                  conceal={false}
                  fg={theme.text}
                  filetype={filetype(stringValue(props.input.filePath))}
                  syntaxStyle={syntax()}
                  content={text}
                />
              )}
              plain={(text) => (
                <text fg={theme.text} wrapMode="word">
                  {text}
                </text>
              )}
            />
          </line_number>
          <Diagnostics diagnostics={props.metadata.diagnostics} filePath={stringValue(props.input.filePath) ?? ""} />
        </BlockTool>
      </Match>
      <Match when={true}>
        <InlineTool
          icon="←"
          pending="正在准备写入…"
          complete={stringValue(props.input.filePath)}
          part={props.part}
        >
          写入 {pathFormatter.format(stringValue(props.input.filePath))}
        </InlineTool>
      </Match>
    </Switch>
  )
}

function Glob(props: ToolProps) {
  const pathFormatter = usePathFormatter()
  return (
    <InlineTool icon="✱" pending="正在查找文件…" complete={stringValue(props.input.pattern)} part={props.part}>
      查找文件 "{stringValue(props.input.pattern)}"{" "}
      <Show when={stringValue(props.input.path)}>于 {pathFormatter.format(stringValue(props.input.path))} </Show>
      <Show when={numberValue(props.metadata.count)}>
        ({numberValue(props.metadata.count)} {numberValue(props.metadata.count) === 1 ? "个匹配" : "个匹配"})
      </Show>
    </InlineTool>
  )
}

function Read(props: ToolProps) {
  const { theme } = useTheme()
  const pathFormatter = usePathFormatter()
  const isRunning = createMemo(() => props.part.state.status === "running")
  const loaded = createMemo(() => {
    if (props.part.state.status !== "completed") return []
    if (props.part.state.time.compacted) return []
    const value = props.metadata.loaded
    if (!value || !Array.isArray(value)) return []
    return value.filter((p): p is string => typeof p === "string")
  })
  return (
    <>
      <InlineTool
        icon="→"
        pending="正在读取文件…"
        complete={stringValue(props.input.filePath)}
        spinner={isRunning()}
        part={props.part}
      >
        读取 {pathFormatter.format(stringValue(props.input.filePath))} {input(props.input, ["filePath"])}
      </InlineTool>
      <For each={loaded()}>
        {(filepath) => (
          <box paddingLeft={3}>
            <text paddingLeft={3} fg={theme.textMuted}>
              ↳ Loaded {pathFormatter.format(filepath)}
            </text>
          </box>
        )}
      </For>
    </>
  )
}

function Grep(props: ToolProps) {
  const pathFormatter = usePathFormatter()
  return (
    <InlineTool icon="✱" pending="正在搜索内容…" complete={stringValue(props.input.pattern)} part={props.part}>
      搜索内容 "{stringValue(props.input.pattern)}"{" "}
      <Show when={stringValue(props.input.path)}>于 {pathFormatter.format(stringValue(props.input.path))} </Show>
      <Show when={numberValue(props.metadata.matches)}>
        ({numberValue(props.metadata.matches)} {numberValue(props.metadata.matches) === 1 ? "个匹配" : "个匹配"})
      </Show>
    </InlineTool>
  )
}

function WebFetch(props: ToolProps) {
  return (
    <InlineTool icon="%" pending="正在从网络获取…" complete={stringValue(props.input.url)} part={props.part}>
      抓取网页 {stringValue(props.input.url)}
    </InlineTool>
  )
}

function WebSearch(props: ToolProps) {
  return (
    <InlineTool icon="◈" pending="正在搜索网络…" complete={stringValue(props.input.query)} part={props.part}>
      {webSearchProviderLabel(props.metadata.provider)} "{stringValue(props.input.query)}"{" "}
      <Show when={numberValue(props.metadata.numResults)}>({numberValue(props.metadata.numResults)} results)</Show>
    </InlineTool>
  )
}

function Task(props: ToolProps) {
  const { theme } = useTheme()
  const { navigate } = useRoute()
  const sync = useSync()
  const dialog = useDialog()

  onMount(() => {
    const sessionID = stringValue(props.metadata.sessionId)
    if (sessionID && !sync.data.message[sessionID]?.length) {
      // Best-effort hydration: the referenced subagent session may already be
      // gone (e.g. server-side data was cleaned up), in which case `sync`
      // rejects via `session.get({ throwOnError: true })`. Swallow that so a
      // stale Task part never surfaces an unhandled rejection.
      void sync.session.sync(sessionID).catch(() => {
            // 会话同步属最佳努力：子代理会话可能已清理，静默忽略避免 unhandledRejection。
          })
    }
  })

  const sessionID = createMemo(() => stringValue(props.metadata.sessionId))
  const messages = createMemo(() => sync.data.message[sessionID() ?? ""] ?? [])

  const tools = createMemo(() => {
    return messages().flatMap((msg) =>
      (sync.data.part[msg.id] ?? [])
        .filter((part): part is ToolPart => part.type === "tool")
        .map((part) => ({ tool: part.tool, state: part.state })),
    )
  })

  const current = createMemo(() =>
    tools().findLast((x) => (x.state.status === "running" || x.state.status === "completed") && x.state.title),
  )

  const status = createMemo(() => sync.data.session_status[sessionID() ?? ""])
  const isRunning = createMemo(() => {
    const value = status()
    return (
      props.part.state.status === "running" ||
      (props.metadata.background === true && value !== undefined && value.type !== "idle")
    )
  })
  const retry = createMemo(() => {
    const value = status()
    if (value?.type !== "retry") return
    return value
  })

  const duration = createMemo(() => {
    const first = messages().find((x) => x.role === "user")?.time.created
    const assistant = (messages().findLast((x) => x.role === "assistant")?.time as { created: number; completed?: number })?.completed
    if (!first || !assistant) return 0
    return assistant - first
  })

  const content = createMemo(() => {
    const description = stringValue(props.input.description)
    if (!description) return ""
    let content = [
      formatSubagentTitle(
        Locale.titlecase(stringValue(props.input.subagent_type) ?? "通用"),
        description,
        props.metadata.background === true,
      ),
    ]

    const retrying = retry()
    if (isRunning() && retrying) {
      content.push(`↳ ${formatSubagentRetry(retrying.attempt, Locale.truncate(retrying.message, 80))}`)
    } else if (isRunning() && tools().length > 0) {
      if (current()) {
        const state = current()!.state
        const title = state.status === "running" || state.status === "completed" ? state.title : undefined
        content.push(`↳ ${Locale.titlecase(current()!.tool)} ${title}`)
      } else content.push(`↳ ${formatSubagentToolcalls(tools().length)}`)
    }

    if (!isRunning() && props.part.state.status === "completed") {
      content.push(`↳ ${formatCompletedSubagentDetail(tools().length, Locale.duration(duration()))}`)
    }

    return content.join("\n")
  })

  return (
    <InlineTool
      icon={props.part.state.status === "completed" ? "✓" : "│"}
      separate={true}
      color={retry() ? theme.error : undefined}
      spinner={isRunning()}
      complete={stringValue(props.input.description)}
      pending="正在委派…"
      part={props.part}
      onClick={() => {
        if (sessionID()) {
          navigate({ type: "session", sessionID: sessionID()! })
        }
        const status = retry()
        if (status) void DialogAlert.show(dialog, "重试错误", status.message)
      }}
    >
      {content()}
    </InlineTool>
  )
}

export function formatSubagentToolcalls(count: number) {
  return `${count} 次工具调用`
}

export function formatSubagentTitle(agent: string, description: string, background: boolean) {
  return `${agent} 任务${background ? "（后台）" : ""} — ${description}`
}

export function formatSubagentRetry(attempt: number, message: string) {
  return `正在重试（第 ${attempt} 次） · ${message}`
}

export function formatCompletedSubagentDetail(toolcalls: number, duration: string) {
  if (toolcalls === 0) return duration
  return `${formatSubagentToolcalls(toolcalls)} · ${duration}`
}

type ExecuteCall = { tool: string; status: "running" | "completed" | "error"; input?: Record<string, unknown> }

function executeCalls(value: unknown): ExecuteCall[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((call) => {
    const item = recordValue(call)
    const tool = stringValue(item?.tool)
    const status = stringValue(item?.status)
    if (!tool || !status || !["running", "completed", "error"].includes(status)) return []
    return [{ tool, status: status as ExecuteCall["status"], input: recordValue(item?.input) }]
  })
}

// The `execute` tool streams child tool calls through metadata, not a child session like Task.
function Execute(props: ToolProps) {
  const ctx = use()
  const { theme } = useTheme()
  const isLoading = createMemo(() => props.part.state.status === "pending" || props.part.state.status === "running")
  const calls = createMemo(() => executeCalls(props.metadata.toolCalls))
  const output = createMemo(() => stripAnsi(props.output?.trim() ?? ""))
  const hasRuntimeError = createMemo(() => props.metadata.error === true)
  const outputPreview = createMemo(() => collapseToolOutput(output(), 4, 4 * Math.max(20, ctx.width - 6)).output)
  const showOutput = createMemo(() => output() && hasRuntimeError())
  const content = createMemo(() => {
    const lines = ["execute"]
    for (const call of calls()) {
      const args = input(call.input ?? {})
      lines.push(`↳ ${call.tool}${args ? ` ${args}` : ""}${call.status === "error" ? "（失败）" : ""}`)
    }
    return lines.join("\n")
  })

  return (
    <>
      <InlineTool
        icon={hasRuntimeError() ? "✗" : props.part.state.status === "completed" ? "✓" : "│"}
        color={hasRuntimeError() ? theme.error : undefined}
        spinner={isLoading()}
        pending="执行中"
        complete={true}
        part={props.part}
      >
        {content()}
      </InlineTool>
      <Show when={showOutput()}>
        <box paddingLeft={3}>
          <For each={outputPreview().split("\n")}>
            {(line, index) => (
              <text paddingLeft={3} fg={theme.error}>
                {index() === 0 ? "↳ " : "  "}
                {line}
              </text>
            )}
          </For>
        </box>
      </Show>
    </>
  )
}

function Edit(props: ToolProps) {
  const ctx = use()
  const { theme, syntax } = useTheme()
  const pathFormatter = usePathFormatter()

  const view = createMemo(() => {
    const diffStyle = ctx.tui.diff_style
    if (diffStyle === "stacked") return "unified"
    // Default to "auto" behavior
    return ctx.width > 120 ? "split" : "unified"
  })

  const ft = createMemo(() => filetype(stringValue(props.input.filePath)))

  const diffContent = createMemo(() => stringValue(props.metadata.diff) ?? "")

  return (
    <Switch>
      <Match when={stringValue(props.metadata.diff) !== undefined}>
        <BlockTool title={"← 编辑 " + pathFormatter.format(stringValue(props.input.filePath))} part={props.part}>
          <box paddingLeft={1}>
            <LimitedContent
              text={diffContent()}
              cols={ctx.width}
              plainColor={theme.textMuted}
              rich={(text) => (
                <diff
                  diff={text}
                  view={view()}
                  filetype={ft()}
                  syntaxStyle={syntax()}
                  showLineNumbers={true}
                  width="100%"
                  wrapMode={ctx.diffWrapMode()}
                  fg={theme.text}
                  addedBg={theme.diffAddedBg}
                  removedBg={theme.diffRemovedBg}
                  contextBg={theme.diffContextBg}
                  addedSignColor={theme.diffHighlightAdded}
                  removedSignColor={theme.diffHighlightRemoved}
                  lineNumberFg={theme.diffLineNumber}
                  lineNumberBg={theme.diffContextBg}
                  addedLineNumberBg={theme.diffAddedLineNumberBg}
                  removedLineNumberBg={theme.diffRemovedLineNumberBg}
                />
              )}
              plain={(text) => (
                <text fg={theme.text} wrapMode="word">
                  {text}
                </text>
              )}
            />
          </box>
          <Diagnostics diagnostics={props.metadata.diagnostics} filePath={stringValue(props.input.filePath) ?? ""} />
        </BlockTool>
      </Match>
      <Match when={true}>
        <InlineTool icon="←" pending="正在准备编辑…" complete={stringValue(props.input.filePath)} part={props.part}>
          编辑 {pathFormatter.format(stringValue(props.input.filePath))} {input({ replaceAll: props.input.replaceAll })}
        </InlineTool>
      </Match>
    </Switch>
  )
}

function ApplyPatch(props: ToolProps) {
  const ctx = use()
  const { theme, syntax } = useTheme()
  const pathFormatter = usePathFormatter()

  const files = createMemo(() => parseApplyPatchFiles(props.metadata.files))

  const view = createMemo(() => {
    const diffStyle = ctx.tui.diff_style
    if (diffStyle === "stacked") return "unified"
    return ctx.width > 120 ? "split" : "unified"
  })

  function Diff(p: { diff: string; filePath: string }) {
    return (
      <box paddingLeft={1}>
        {/* apply_patch 的每个文件 patch 都可能很大：一次改 20 个文件就是 20 份
            diff 并存，不设闸门会直接把句柄表吃光（表现为「打开会话即退出」）。 */}
        <LimitedContent
          text={p.diff}
          cols={ctx.width}
          plainColor={theme.textMuted}
          rich={(text) => (
            <diff
              diff={text}
              view={view()}
              filetype={filetype(p.filePath)}
              syntaxStyle={syntax()}
              showLineNumbers={true}
              width="100%"
              wrapMode={ctx.diffWrapMode()}
              fg={theme.text}
              addedBg={theme.diffAddedBg}
              removedBg={theme.diffRemovedBg}
              contextBg={theme.diffContextBg}
              addedSignColor={theme.diffHighlightAdded}
              removedSignColor={theme.diffHighlightRemoved}
              lineNumberFg={theme.diffLineNumber}
              lineNumberBg={theme.diffContextBg}
              addedLineNumberBg={theme.diffAddedLineNumberBg}
              removedLineNumberBg={theme.diffRemovedLineNumberBg}
            />
          )}
          plain={(text) => (
            <text fg={theme.diffAdded} wrapMode="word">
              {text}
            </text>
          )}
        />
      </box>
    )
  }

  function title(file: { type: string; relativePath: string; filePath: string; deletions: number }) {
    if (file.type === "delete") return "# 已删除 " + file.relativePath
    if (file.type === "add") return "# 已创建 " + file.relativePath
    if (file.type === "move") return "# 已移动 " + pathFormatter.format(file.filePath) + " → " + file.relativePath
    return "← 已修补 " + file.relativePath
  }

  return (
    <Switch>
      <Match when={files().length > 0}>
        <For each={files()}>
          {(file) => (
            <BlockTool title={title(file)} part={props.part}>
              <Show
                when={file.type !== "delete"}
                fallback={
                  <text fg={theme.diffRemoved}>
                    -{file.deletions} line{file.deletions !== 1 ? "s" : ""}
                  </text>
                }
              >
                <Diff diff={file.patch} filePath={file.filePath} />
                <Diagnostics diagnostics={props.metadata.diagnostics} filePath={file.movePath ?? file.filePath} />
              </Show>
            </BlockTool>
          )}
        </For>
      </Match>
      <Match when={true}>
        <InlineTool icon="%" pending="正在准备补丁…" failure="补丁失败" complete={false} part={props.part}>
          Patch
        </InlineTool>
      </Match>
    </Switch>
  )
}

function TodoWrite(props: ToolProps) {
  const todos = createMemo(() => parseTodos(props.input.todos))
  return (
    <Switch>
      <Match when={parseTodos(props.metadata.todos).length}>
        <BlockTool title="# 待办" part={props.part}>
          <box>
            <For each={todos()}>{(todo) => <TodoItem status={todo.status} content={todo.content} />}</For>
          </box>
        </BlockTool>
      </Match>
      <Match when={true}>
        <InlineTool
          icon="⚙"
          pending="正在更新待办…"
          failure="待办更新失败"
          complete={false}
          part={props.part}
        >
          Updating todos...
        </InlineTool>
      </Match>
    </Switch>
  )
}

function Question(props: ToolProps) {
  const { theme } = useTheme()
  const questions = createMemo(() => parseQuestions(props.input.questions))
  const answers = createMemo(() => parseQuestionAnswers(props.metadata.answers))
  const count = createMemo(() => questions().length)

  function format(answer?: ReadonlyArray<string>) {
    if (!answer?.length) return "（无回答）"
    return answer.join(", ")
  }

  return (
    <Switch>
      <Match when={answers()}>
        <BlockTool title="# 问题" part={props.part}>
          <box gap={1}>
            <For each={questions()}>
              {(q, i) => (
                <box flexDirection="column">
                  <text fg={theme.textMuted}>{q.question}</text>
                  <text fg={theme.text}>{format(answers()?.[i()])}</text>
                </box>
              )}
            </For>
          </box>
        </BlockTool>
      </Match>
      <Match when={true}>
        <InlineTool icon="→" pending="正在提问…" complete={count()} part={props.part}>
          Asked {count()} question{count() !== 1 ? "s" : ""}
        </InlineTool>
      </Match>
    </Switch>
  )
}

function Skill(props: ToolProps) {
  return (
    <InlineTool icon="→" pending="正在加载技能…" complete={stringValue(props.input.name)} part={props.part}>
      Skill "{stringValue(props.input.name)}"
    </InlineTool>
  )
}

function Diagnostics(props: { diagnostics: unknown; filePath: string }) {
  const { theme } = useTheme()
  const terminalEnvironment = useTuiTerminalEnvironment()
  const errors = createMemo(() => {
    const normalized = normalizePath(
      typeof props.filePath === "string" ? props.filePath : "",
      terminalEnvironment.platform,
    )
    return parseDiagnostics(props.diagnostics, normalized)
  })

  return (
    <Show when={errors().length}>
      <box>
        <For each={errors()}>
          {(diagnostic) => (
            <text fg={theme.error}>
              Error [{diagnostic.range.start.line + 1}:{diagnostic.range.start.character + 1}] {diagnostic.message}
            </text>
          )}
        </For>
      </box>
    </Show>
  )
}

function input(input: Record<string, unknown>, omit?: string[]): string {
  const primitives = Object.entries(input).filter(([key, value]) => {
    if (omit?.includes(key)) return false
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
  })
  if (primitives.length === 0) return ""
  return `[${primitives.map(([key, value]) => `${key}=${value}`).join(", ")}]`
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

const toolDisplays = new Set([
  "bash",
  "glob",
  "read",
  "grep",
  "webfetch",
  "websearch",
  "write",
  "edit",
  "task",
  "apply_patch",
  "todowrite",
  "question",
  "skill",
  "execute",
])

export function toolDisplay(tool: string) {
  return toolDisplays.has(tool) ? tool : "generic"
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return
  return value as Record<string, unknown>
}

export function parseApplyPatchFiles(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const file = recordValue(item)
    if (!file) return []
    const type = stringValue(file.type)
    const relativePath = stringValue(file.relativePath)
    const filePath = stringValue(file.filePath)
    const patch = stringValue(file.patch)
    const deletions = numberValue(file.deletions)
    if (!type || !relativePath || !filePath || patch === undefined || deletions === undefined) return []
    return [{ type, relativePath, filePath, patch, deletions, movePath: stringValue(file.movePath) }]
  })
}

export function parseTodos(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const todo = recordValue(item)
    const status = stringValue(todo?.status)
    const content = stringValue(todo?.content)
    return status && content ? [{ status, content }] : []
  })
}

export function parseQuestions(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const question = stringValue(recordValue(item)?.question)
    return question ? [{ question }] : []
  })
}

export function parseQuestionAnswers(value: unknown) {
  if (!Array.isArray(value)) return
  return value.map((answer) =>
    Array.isArray(answer) ? answer.filter((item): item is string => typeof item === "string") : [],
  )
}

export function parseDiagnostics(value: unknown, filePath: string) {
  const diagnostics = recordValue(value)?.[filePath]
  if (!Array.isArray(diagnostics)) return []
  return diagnostics
    .flatMap((item) => {
      const diagnostic = recordValue(item)
      const start = recordValue(recordValue(diagnostic?.range)?.start)
      const line = numberValue(start?.line)
      const character = numberValue(start?.character)
      const message = stringValue(diagnostic?.message)
      if (diagnostic?.severity !== 1 || line === undefined || character === undefined || !message) return []
      return [{ range: { start: { line, character } }, message }]
    })
    .slice(0, 3)
}
