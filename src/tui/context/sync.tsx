import type {
  Message,
  Agent,
  Provider,
  Session,
  Part,
  Config,
  Todo,
  Command,
  PermissionRequest,
  QuestionRequest,
  LspStatus,
  McpStatus,
  McpResource,
  FormatterStatus,
  SessionStatus,
  ProviderListResponse,
  ProviderAuthMethod,
  VcsInfo,
  SnapshotFileDiff,
  ConsoleState,
} from "@gyccode/protocol/v2"
import { logError, logWarn } from "@core/observability/log-error"
import { createStore, produce, reconcile } from "solid-js/store"
import { useProject } from "./project"
import { useEvent } from "./event"
import { useSDK } from "./sdk"
import { useTuiStartup } from "./runtime"
import { createSimpleContext } from "./helper"
import { useExit } from "./exit"
import { useArgs } from "./args"
import { batch, createSignal, onCleanup, onMount } from "solid-js"
import path from "path"
import { tuiTiming } from "../util/timing"
import { capDiffByBytes } from "../util/diff-budget"
import { isOrphanPartEvent } from "./part-guard"
import { useKV } from "./kv"
import { usePermission } from "./permission"
import {
  classifyDeltaArrival,
  classifyPendingDeltas,
  createCompletionWatermark,
  createDeltaFlushController,
  createDropCounter,
  DELTA_FLUSH_MS,
  pendingDeltaKey,
  type PendingDelta,
} from "./delta-flush"

/**
 * 把单个查询的失败隔离掉：失败时记录并返回 undefined，绝不让 rejection 冒泡。
 *
 * 为什么必须有：非阻塞阶段的查询若冒泡到 Promise.all，rejection 无 handler →
 * unhandledRejection → crash-classify 判为不可恢复 → degrade(reason, 1) →
 * 进安全模式并 process.exit(1)。表现为「长会话里偶发退回 fallback 甚至重启」，
 * 与任何类型/渲染错误都无关，难以归因。
 */
export function safeQuery<T>(
  name: string,
  promise: Promise<T>,
  onError: (name: string, error: unknown) => void = (queryName, error) => {
    logWarn("tui.sync", `bootstrap 查询失败：${queryName}`, {
      error: error instanceof Error ? error.message : String(error),
      name: error instanceof Error ? error.name : undefined,
    })
  },
): Promise<T | undefined> {
  return promise.catch((error) => {
    onError(name, error)
    return undefined
  })
}

const emptyConsoleState: ConsoleState = {
  consoleManagedProviders: [],
  switchableOrgCount: 0,
}

/**
 * 积分/套餐状态。
 *
 * 服务端 /experimental/console 已返回这些字段，但协议类型是生成物
 * （src/protocol/v2/gen/types.gen.ts），本仓库不含其代码生成脚本，故在此
 * 声明本地类型并做一次 unknown 收窄，避免手改生成物。
 */
export type CreditsState = {
  planName?: string
  balance?: number
  monthlyQuota?: number
  monthlyUsed?: number
  creditsResetAt?: number
}

const emptyCredits: CreditsState = {}

const pickCredits = (state: ConsoleState): CreditsState => {
  const raw = state as unknown as Record<string, unknown>
  const num = (key: string) => (typeof raw[key] === "number" ? (raw[key] as number) : undefined)
  const str = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string) : undefined)
  return {
    planName: str("planName"),
    balance: num("balance"),
    monthlyQuota: num("monthlyQuota"),
    monthlyUsed: num("monthlyUsed"),
    creditsResetAt: num("creditsResetAt"),
  }
}

function search<T>(items: T[], target: string, key: (item: T) => string) {
  let left = 0
  let right = items.length - 1
  while (left <= right) {
    const middle = Math.floor((left + right) / 2)
    const item = items[middle]
    if (item === undefined) break
    const value = key(item)
    if (value === target) return { found: true, index: middle }
    if (value < target) left = middle + 1
    else right = middle - 1
  }
  return { found: false, index: left }
}

function compareMessage(a: Message, b: Message) {
  return a.time.created - b.time.created || a.id.localeCompare(b.id)
}

const messageKey = (message: Message) => message.time.created + message.id

// 事件到达序（单调递增，全局共用一个计数器）。事件派发是同步 FIFO
// （src/tui/context/sdk.tsx 的 flush 里逐个 emit），故到达序即处理序：
// 据此可判定「delta 早于还是晚于 message.updated 的 completed 到达」。
let arrivalSeq = 0
const nextArrivalSeq = () => ++arrivalSeq
// 完成水位线与丢弃计数器放在模块级：messageID 全局唯一，且 provider 重建后
// 仍需保留水位线（否则重建瞬间的 in-flight delta 会被误判为「完成后到达」）。
const completedWatermark = createCompletionWatermark()
const dropCounter = createDropCounter()

// produce 回调必须显式标注 SyncStore：solid-js 的 StoreSetter 函数分支返回
// `T | CustomPartial<T>`，靠推断会把 draft 推成并集，所有顶层字段都被视为可空。
type SyncStore = {
  status: "loading" | "partial" | "complete"
  provider: Provider[]
  provider_default: Record<string, string>
  provider_next: ProviderListResponse
  console_state: ConsoleState
  credits: CreditsState
  capabilities: {
    experimentalBackgroundSubagents: boolean
  }
  provider_auth: Record<string, ProviderAuthMethod[]>
  agent: Agent[]
  command: Command[]
  permission: {
    [sessionID: string]: PermissionRequest[]
  }
  question: {
    [sessionID: string]: QuestionRequest[]
  }
  config: Config
  session: Session[]
  session_status: {
    [sessionID: string]: SessionStatus
  }
  session_diff: {
    [sessionID: string]: SnapshotFileDiff[]
  }
  /**
   * diff 因字节预算被裁掉的文件数。capDiffByBytes 的模块注释写明「把被裁数量
   * 带给 UI，避免静默丢 diff」，此前只取 .diff 把 truncated/dropped 整个丢掉，
   * 于是截断发生与否在界面上完全不可见。
   */
  session_diff_dropped: {
    [sessionID: string]: number
  }
  todo: {
    [sessionID: string]: Todo[]
  }
  message: {
    [sessionID: string]: Message[]
  }
  part: {
    [messageID: string]: Part[]
  }
  lsp: LspStatus[]
  mcp: {
    [key: string]: McpStatus
  }
  mcp_resource: {
    [key: string]: McpResource
  }
  formatter: FormatterStatus[]
  vcs: VcsInfo | undefined
  session_cwd: {
    [sessionID: string]: string
  }
  session_instructions: {
    [sessionID: string]: string[]
  }
  session_goal: {
    [sessionID: string]: {
      condition: string
      lastVerdict?: {
        ok: boolean
        impossible?: boolean
        error?: boolean
        reason: string
        attempt: number
      }
    }
  }
}

export const {
  context: SyncContext,
  use: useSync,
  provider: SyncProvider,
} = createSimpleContext({
  name: "Sync",
  init: () => {
    const startup = useTuiStartup()
    const kv = useKV()
    const permission = usePermission()
    const [bootReady, setBootReady] = createSignal(false)
    setTimeout(() => setBootReady(true), 5000).unref?.()
    const [store, setStore] = createStore<SyncStore>({
      provider_next: {
        all: [],
        default: {},
        connected: [],
      },
      console_state: emptyConsoleState,
      credits: emptyCredits,
      capabilities: {
        experimentalBackgroundSubagents: false,
      },
      provider_auth: {},
      config: {},
      status: "loading",
      agent: [],
      permission: {},
      question: {},
      command: [],
      provider: [],
      provider_default: {},
      session: [],
      session_status: {},
      session_diff: {},
      session_diff_dropped: {},
      todo: {},
      message: {},
      part: {},
      lsp: [],
      mcp: {},
      mcp_resource: {},
      formatter: [],
      vcs: undefined,
      session_cwd: {},
      session_instructions: {},
      session_goal: {},
    })

    const event = useEvent()
    const project = useProject()
    const sdk = useSDK()

    const fullSyncedSessions = new Set<string>()
    const syncingSessions = new Map<string, Promise<void>>()
    const hydratingSessions = new Map<string, { messages: Set<string>; parts: Set<string> }>()
    const touchMessage = (sessionID: string, messageID: string) => {
      hydratingSessions.get(sessionID)?.messages.add(messageID)
    }
    const touchPart = (sessionID: string, partID: string) => {
      hydratingSessions.get(sessionID)?.parts.add(partID)
    }

    // Bound the number of sessions whose hydrated message/part data is retained
    // in memory. Per-session caps (100 messages) are not enough by themselves:
    // over a long run with many visited sessions the session count grows without
    // bound. Keep the most-recently-viewed MAX_HYDRATED_SESSIONS; evicted
    // sessions re-hydrate from the local server on demand when revisited.
    const MAX_HYDRATED_SESSIONS = 20
    const hydratedOrder: string[] = []
    const markRecent = (sessionID: string) => {
      const index = hydratedOrder.indexOf(sessionID)
      if (index >= 0) hydratedOrder.splice(index, 1)
      hydratedOrder.push(sessionID)
    }
    const evictSessionData = (sessionID: string) => {
      const messages = store.message[sessionID] ?? []
      batch(() => {
        setStore(
          produce((draft: SyncStore) => {
            for (const message of messages) delete draft.part[message.id]
            delete draft.message[sessionID]
            delete draft.todo[sessionID]
            delete draft.session_diff[sessionID]
            // 与 session.deleted 保持一致：清理全部按 sessionID 索引的字段，
            // 避免 LRU 淘汰的会话残留孤儿记录（长跑 + 浏览多会话时无限累积）。
            delete draft.session_status[sessionID]
            delete draft.session_cwd[sessionID]
            delete draft.session_instructions[sessionID]
            delete draft.session_goal[sessionID]
            delete draft.permission[sessionID]
            delete draft.question[sessionID]
          }),
        )
      })
      fullSyncedSessions.delete(sessionID)
      // 会话被淘汰：该会话所有消息的水位线一并清理（否则长跑单调增长）
      for (const message of messages) completedWatermark.delete(message.id)
    }
    // 当前在屏会话（sync 调用即「上屏」信号），淘汰时跳过它。
    // 事件路径也会 markRecent（见 message.updated），若没有这个钉住项，
    // 「在屏会话安静 + 20 个子代理会话在后台刷事件」会把正在看的会话淘汰掉。
    let onScreenSessionID: string | undefined
    const pruneHydratedSessions = () => {
      while (hydratedOrder.length > MAX_HYDRATED_SESSIONS) {
        const index = hydratedOrder.findIndex((id) => id !== onScreenSessionID)
        if (index < 0) break
        const [oldest] = hydratedOrder.splice(index, 1)
        if (oldest === undefined) break
        evictSessionData(oldest)
      }
    }

    // 流式 delta 上屏调度（对标 pi agent 的 16ms 节奏）：涓流逐 token 立即
    // 上屏，洪泛按 DELTA_FLUSH_MS 窗口合并为一次 store 写。避免高频 token
    // 逐个触发整块 markdown 重解析（tree-sitter WASM）导致长回复渲染跟不上。
    let pendingDeltas = new Map<string, PendingDelta>()
    // 消息完成水位线：messageID → 完成事件（message.updated 带 time.completed）
    // 的到达序。用于把「完成后到达的残留 delta」与「仅被 30ms 攒批延迟的
    // delta」分开：前者丢弃，后者必须写入。


    const flushDeltas = () => {
      if (pendingDeltas.size === 0) return
      const deltas = pendingDeltas
      pendingDeltas = new Map()
      // 到达序判定：晚于完成水位线的残留 delta 丢弃（不污染已完结消息）；
      // 早于/等于水位线的只是被攒批延迟，必须写入，不能丢字。
      const { apply, drop } = classifyPendingDeltas(deltas.values(), completedWatermark.read())
      if (drop.length > 0) {
        // 丢弃必须可观测：否则「末段文字丢失」在运行期完全无声。
        // 限频输出（流式期可达 60 次/秒），计数不丢。
        for (const dropped of drop) {
          const r = dropCounter.record(dropped.messageID, 1)
          if (!r.emit) continue
          logWarn("tui.sync", "完成后到达的流式增量已丢弃", {
            messageID: dropped.messageID,
            partID: dropped.partID,
            field: dropped.field,
            dropped: r.dropped,
            suppressed: r.suppressed,
          })
        }
      }
      if (apply.length === 0) return
      batch(() => {
        for (const delta of apply) {
          touchPart(delta.sessionID, delta.partID)
          const parts = store.part[delta.messageID]
          if (!parts) continue
          const result = search(parts, delta.partID, (p) => p.id)
          if (!result.found) continue
          setStore(
            "part",
            delta.messageID,
            produce((draft) => {
              const part = draft[result.index]
              if (part === undefined) return
              const field = delta.field as keyof typeof part
              const existing = part[field] as string | undefined
              ;(part[field] as string) = (existing ?? "") + delta.text
            }),
          )
        }
      })
    }
    const deltaFlush = createDeltaFlushController(flushDeltas, DELTA_FLUSH_MS)
    onCleanup(() => deltaFlush.dispose())

    function sessionListQuery(): { scope?: "project"; path?: string } {
      if (!kv.get("session_directory_filter_enabled", true)) return { scope: "project" }
      if (!project.data.instance.path.worktree || !project.data.instance.path.directory) return { scope: "project" }
      return {
        path: path
          .relative(path.resolve(project.data.instance.path.worktree), project.data.instance.path.directory)
          .replaceAll("\\", "/"),
      }
    }

    function listSessions() {
      return sdk.client.session
        .list({ start: Date.now() - 30 * 24 * 60 * 60 * 1000, ...sessionListQuery() })
        .then((x) => (x.data ?? []).toSorted((a, b) => a.id.localeCompare(b.id)))
    }

    const unsubEvent = event.subscribe((event, { directory, workspace }) => {
      // 到达序：事件派发是同步 FIFO，故到达序即处理序。用于把「完成后到达的
      // 残留 delta」与「仅被 30ms 攒批延迟的 delta」区分开。
      const seq = nextArrivalSeq()
      switch (event.type) {
        case "server.instance.disposed":
          void bootstrap()
          break
        case "permission.replied": {
          const requests = store.permission[event.properties.sessionID]
          if (!requests) break
          const match = search(requests, event.properties.requestID, (r) => r.id)
          if (!match.found) break
          setStore(
            "permission",
            event.properties.sessionID,
            produce((draft) => {
              ;(draft as PermissionRequest[]).splice(match.index, 1)
            }),
          )
          break
        }

        case "permission.asked": {
          const request = event.properties
          if (permission.auto) {
            void sdk.client.permission
              .reply({
                requestID: request.id,
                reply: "once",
                directory,
                workspace,
              })
              .catch(() => {
                // 用户已作选择，回复失败只影响服务端记录，不阻断本地会话。
              })
            break
          }
          const requests = store.permission[request.sessionID]
          if (!requests) {
            setStore("permission", request.sessionID, [request])
            break
          }
          const match = search(requests, request.id, (r) => r.id)
          if (match.found) {
            setStore("permission", request.sessionID, match.index, reconcile(request))
            break
          }
          setStore(
            "permission",
            request.sessionID,
            produce((draft) => {
              ;(draft as any).splice(match.index, 0, request)
            }),
          )
          break
        }

        case "question.replied":
        case "question.rejected": {
          const requests = store.question[event.properties.sessionID]
          if (!requests) break
          const match = search(requests, event.properties.requestID, (r) => r.id)
          if (!match.found) break
          setStore(
            "question",
            event.properties.sessionID,
            produce((draft) => {
              ;(draft as any).splice(match.index, 1)
            }),
          )
          break
        }

        case "question.asked": {
          const request = event.properties
          const requests = store.question[request.sessionID]
          if (!requests) {
            setStore("question", request.sessionID, [request])
            break
          }
          const match = search(requests, request.id, (r) => r.id)
          if (match.found) {
            setStore("question", request.sessionID, match.index, reconcile(request))
            break
          }
          setStore(
            "question",
            request.sessionID,
            produce((draft) => {
              ;(draft as QuestionRequest[]).splice(match.index, 0, request)
            }),
          )
          break
        }

        case "todo.updated":
          setStore("todo", event.properties.sessionID, event.properties.todos)
          break

        case "session.diff": {
          const capped = capDiffByBytes(event.properties.diff)
          batch(() => {
            setStore("session_diff", event.properties.sessionID, capped.diff)
            setStore("session_diff_dropped", event.properties.sessionID, capped.dropped)
          })
          break
        }

        case "session.deleted": {
          const id = event.properties.info.id
          const result = search(store.session, id, (s) => s.id)
          batch(() => {
            if (result.found) {
              setStore(
                "session",
                produce((draft) => {
                  ;(draft as any[]).splice(result.index, 1)
                }),
              )
            }
            // Prune per-session maps so a long-running session cannot retain
            // orphaned messages/parts/todos after a session is deleted.
            setStore(
              produce((draft: SyncStore) => {
                const messages = draft.message[id] ?? []
                for (const message of messages) delete draft.part[message.id]
                delete draft.message[id]
                delete draft.todo[id]
                delete draft.session_diff[id]
                delete draft.session_status[id]
                delete draft.session_cwd[id]
                delete draft.session_instructions[id]
                delete draft.session_goal[id]
                delete draft.permission[id]
                delete draft.question[id]
              }),
            )
          })
          break
        }
        case "session.updated": {
          const result = search(store.session, event.properties.info.id, (s) => s.id)
          if (result.found) {
            setStore("session", result.index, reconcile(event.properties.info))
            break
          }
          setStore(
            "session",
            produce((draft) => {
              ;(draft as any[]).splice(result.index, 0, event.properties.info)
            }),
          )
          break
        }

        case "session.next.moved": {
          const result = search(store.session, event.properties.sessionID, (s) => s.id)
          if (!result.found) break
          setStore(
            "session",
            result.index,
            produce((session: Session) => {
              session.directory = event.properties.location.directory
              session.path = event.properties.subdirectory
              session.workspaceID = event.properties.location.workspaceID
              session.time.updated = event.properties.timestamp
            }),
          )
          break
        }

        case "session.cwd": {
          const { sessionID, cwd } = event.properties as { sessionID: string; cwd: string }
          setStore("session_cwd", sessionID, cwd)
          break
        }

        case "session.instructions": {
          const { sessionID, files } = event.properties as { sessionID: string; files: string[] }
          setStore("session_instructions", sessionID, files)
          break
        }

        case "session.goal": {
          const properties = event.properties as {
            sessionID: string
            goal?: { condition: string }
            lastVerdict?: {
              ok: boolean
              impossible?: boolean
              error?: boolean
              reason: string
              attempt: number
            }
          }
          if (properties.goal) {
            setStore("session_goal", properties.sessionID, {
              condition: properties.goal.condition,
              lastVerdict: properties.lastVerdict,
            })
          } else {
            setStore("session_goal", produce((draft) => {
              delete draft[properties.sessionID]
            }))
          }
          break
        }

        case "session.status": {
          setStore("session_status", event.properties.sessionID, event.properties.status)
          break
        }

        case "message.updated": {
          // 终态锚点：早于该到达序的 delta 仍须落库（只是被攒批延迟），
          // 晚于它的残留 delta 在 flush 时丢弃，不污染已完结消息。
          const completedAt =
            "completed" in event.properties.info.time ? event.properties.info.time.completed : undefined
          if (completedAt !== undefined) {
            completedWatermark.mark(event.properties.info.id, seq)
          }
          touchMessage(event.properties.info.sessionID, event.properties.info.id)
          const messages = store.message[event.properties.info.sessionID]
          if (!messages) {
            setStore("message", event.properties.info.sessionID, [event.properties.info])
            break
          }
          const result = search(messages, messageKey(event.properties.info), messageKey)
          if (result.found) {
            setStore("message", event.properties.info.sessionID, result.index, reconcile(event.properties.info))
            break
          }
          setStore(
            "message",
            event.properties.info.sessionID,
            produce((draft) => {
              ;(draft as any[]).splice(result.index, 0, event.properties.info)
            }),
          )
          const updated = store.message[event.properties.info.sessionID]
          if (updated && updated.length > 100) {
            const oldest = updated[0]
            if (oldest === undefined) break
            // 最旧消息被淘汰：其水位线一并清理，避免长会话单调增长
            completedWatermark.delete(oldest.id)
            batch(() => {
              setStore(
                "message",
                event.properties.info.sessionID,
                produce((draft) => {
                  ;(draft as any[]).shift()
                }),
              )
              setStore(
                "part",
                produce((draft) => {
                  delete draft[oldest.id]
                }),
              )
            })
          }
          break
        }
        case "message.removed": {
          // 消息已删除：其水位线不再可能收到 delta，及时清理（长会话单调增长）
          completedWatermark.delete(event.properties.messageID)
          touchMessage(event.properties.sessionID, event.properties.messageID)
          const messages = store.message[event.properties.sessionID]
          if (!messages) break
          const index = messages.findIndex((message) => message.id === event.properties.messageID)
          if (index !== -1) {
            setStore(
              "message",
              event.properties.sessionID,
              produce((draft) => {
                ;(draft as any[]).splice(index, 1)
              }),
            )
          }
          break
        }
        case "message.part.updated": {
          touchPart(event.properties.part.sessionID, event.properties.part.id)
          // 孤儿拦截：父消息已被淘汰/删除时不再重建 part 条目，否则该条目
          // 永无清理路径（淘汰/删除/LRU 均遍历不到它），store.part 单调增长。
          const sessionMessages = store.message[event.properties.part.sessionID]
          if (isOrphanPartEvent(sessionMessages, event.properties.part.messageID)) break
          const parts = store.part[event.properties.part.messageID]
          if (!parts) {
            setStore("part", event.properties.part.messageID, [event.properties.part])
            break
          }
          const result = search(parts, event.properties.part.id, (p) => p.id)
          if (result.found) {
            setStore("part", event.properties.part.messageID, result.index, reconcile(event.properties.part))
            break
          }
          setStore(
            "part",
            event.properties.part.messageID,
            produce((draft) => {
              ;(draft as any[]).splice(result.index, 0, event.properties.part)
            }),
          )
          break
        }

        case "message.part.delta": {
          const arrival = classifyDeltaArrival(seq, completedWatermark.get(event.properties.messageID))
          const key = pendingDeltaKey(
            event.properties.messageID,
            event.properties.partID,
            event.properties.field,
            arrival,
          )
          const existing = pendingDeltas.get(key)
          if (existing) existing.text += event.properties.delta
          else
            pendingDeltas.set(key, {
              sessionID: event.properties.sessionID,
              messageID: event.properties.messageID,
              partID: event.properties.partID,
              field: event.properties.field,
              text: event.properties.delta,
              seq,
            })
          deltaFlush.schedule()
          break
        }

        case "message.part.removed": {
          touchPart(event.properties.sessionID, event.properties.partID)
          const parts = store.part[event.properties.messageID]
          if (!parts) break
          const result = search(parts, event.properties.partID, (p) => p.id)
          if (result.found) {
            setStore(
              "part",
              event.properties.messageID,
              produce((draft) => {
                ;(draft as any[]).splice(result.index, 1)
              }),
            )
          }
          break
        }

        case "lsp.updated": {
          const workspace = project.workspace.current()
          void sdk.client.lsp
            .status({ workspace })
            .then((x) => setStore("lsp", x.data ?? []))
            .catch(() => {
              // LSP 状态刷新属诊断旁路：失败不阻断同步主流程。
            })
          break
        }

        case "vcs.branch.updated": {
          // 该事件只带 branch，schema 里没有 workspace/directory 字段
          // （src/schema/vcs-event.ts:7-12），无法做跨工作区过滤。
          // 此前这里写的是 `workspace === project.workspace.current()`——同一个 memo
          // 连读两次必然相等，守卫恒真、形同虚设，只能老老实实赋值。
          setStore("vcs", { branch: event.properties.branch })
          break
        }
      }
    })
    // 事件订阅此前丢弃了退订句柄：SDKProvider 每次重建都会再叠一份 handler，
    // 且这些 handler 持续写 store。退订后组件卸载即失效。
    onCleanup(unsubEvent)

    const exit = useExit()
    const args = useArgs()

    async function bootstrap(input: { fatal?: boolean } = {}) {
      const fatal = input.fatal ?? true
      tuiTiming("bootstrap start (blocking APIs issued)")
      const workspace = project.workspace.current()
      const projectPromise = project.sync()
      // 会话列表查询依赖 project.sync 填充 instance.path.worktree/directory
      // （sessionListQuery 据此决定目录过滤口径），不能提前到 sync 之前。
      const sessionListPromise = projectPromise.then(() => listSessions())

      // blocking - include session.list when continuing a session
      const providersPromise = sdk.client.config.providers({ workspace }, { throwOnError: true })
      const providerListPromise = sdk.client.provider.list({ workspace }, { throwOnError: true })
      const capabilitiesPromise = sdk.client.experimental.capabilities
        .get({ workspace }, { throwOnError: true })
        .then((x) => x.data)
        .catch((cause) => {
          logWarn("tui.sync", "获取能力失败", { cause: String(cause) })
          return undefined
        })
      const consoleStatePromise = sdk.client.experimental.console
        .get({ workspace }, { throwOnError: true })
        .then((x) => x.data)
        .catch(() => emptyConsoleState)
      const agentsPromise = sdk.client.app.agents({ workspace }, { throwOnError: true })
      const configPromise = sdk.client.config.get({ workspace }, { throwOnError: true })
      await Promise.all([
        providersPromise,
        providerListPromise,
        agentsPromise,
        configPromise,
        projectPromise,
        ...(args.continue ? [sessionListPromise] : []),
      ])
        .then(async () => {
          const providersResponse = providersPromise.then((x) => x.data!)
          const providerListResponse = providerListPromise.then((x) => x.data!)
          const agentsResponse = agentsPromise.then((x) => x.data ?? [])
          const configResponse = configPromise.then((x) => x.data!)
          const sessionListResponse = args.continue ? sessionListPromise : undefined

          return Promise.all([
            providersResponse,
            providerListResponse,
            agentsResponse,
            configResponse,
            ...(sessionListResponse ? [sessionListResponse] : []),
          ]).then((responses) => {
            const providers = responses[0]
            const providerList = responses[1]
            const agents = responses[2]
            const config = responses[3]
            const sessions = responses[4]

            batch(() => {
              setStore("provider", reconcile(providers.providers))
              setStore("provider_default", reconcile(providers.default))
              setStore("provider_next", reconcile(providerList))
              setStore("agent", reconcile(agents))
              setStore("config", reconcile(config))
              if (sessions !== undefined) setStore("session", reconcile(sessions))
            })
          })
        })
        .then(() => {
          tuiTiming("bootstrap blocking phase done (mode bar can render)")
          if (store.status !== "complete") setStore("status", "partial")
          // non-blocking：capabilities/console 与状态类查询并行，不阻塞首帧
          void Promise.all([
            ...(args.continue
              ? []
              : [
                  safeQuery(
                    "session.list",
                    sessionListPromise.then((sessions) => setStore("session", reconcile(sessions))),
                  ),
                ]),
            capabilitiesPromise
              .then((capabilities) => {
                setStore("capabilities", "experimentalBackgroundSubagents", capabilities?.backgroundSubagents === true)
              })
              .catch((cause) => {
                logWarn("tui.sync", "获取控制台状态失败", { cause: String(cause) })
                return undefined
              }),
            consoleStatePromise
              .then((consoleState) => {
                setStore("console_state", reconcile(consoleState))
                setStore("credits", reconcile(pickCredits(consoleState)))
              })
              .catch((cause) => {
                logWarn("tui.sync", "获取控制台状态失败", { cause: String(cause) })
                return undefined
              }),
            safeQuery(
              "command.list",
              sdk.client.command.list({ workspace }).then((x) => setStore("command", reconcile(x.data ?? []))),
            ),
            safeQuery(
              "lsp.status",
              sdk.client.lsp.status({ workspace }).then((x) => setStore("lsp", reconcile(x.data ?? []))),
            ),
            safeQuery(
              "mcp.status",
              sdk.client.mcp.status({ workspace }).then((x) => setStore("mcp", reconcile(x.data ?? {}))),
            ),
            safeQuery(
              "mcp_resource.list",
              sdk.client.experimental.resource
                .list({ workspace })
                .then((x) => setStore("mcp_resource", reconcile(x.data ?? {}))),
            ),
            safeQuery(
              "formatter.status",
              sdk.client.formatter.status({ workspace }).then((x) => setStore("formatter", reconcile(x.data ?? []))),
            ),
            safeQuery(
              "session.status",
              sdk.client.session.status({ workspace }).then((x) => {
                setStore("session_status", reconcile(x.data ?? {}))
              }),
            ),
            safeQuery(
              "provider.auth",
              sdk.client.provider.auth({ workspace }).then((x) => setStore("provider_auth", reconcile(x.data ?? {}))),
            ),
            safeQuery("vcs.get", sdk.client.vcs.get({ workspace }).then((x) => setStore("vcs", reconcile(x.data)))),
            safeQuery("project.workspace.sync", project.workspace.sync()),
          ])
            .catch((cause) => {
              logWarn("tui.sync", "非阻塞 bootstrap 查询失败", { cause: String(cause) })
            })
            .finally(() => {
              // 无论各查询成败，状态都必须推进到 complete（否则永远停在 partial）
              setStore("status", "complete")
              tuiTiming("bootstrap non-blocking phase done (status=complete)")
            })
        })
        .catch(async (e) => {
          logError("tui.sync", e, {
            error: e instanceof Error ? e.message : String(e),
            name: e instanceof Error ? e.name : undefined,
            stack: e instanceof Error ? e.stack : undefined,
          })
          setStore("status", "partial")
        })
    }

    onMount(() => {
      void bootstrap()
    })

    const result = {
      data: store,
      set: setStore,
      get status() {
        return store.status
      },
      get ready() {
        if (startup.skipInitialLoading) return true
        if (bootReady()) return true
        return store.status !== "loading"
      },
      get path() {
        return project.instance.path()
      },
      session: {
        get(sessionID: string) {
          const match = search(store.session, sessionID, (s) => s.id)
          if (match.found) return store.session[match.index]
          return undefined
        },
        query() {
          return sessionListQuery()
        },
        async refresh() {
          const list = await listSessions()
          setStore("session", reconcile(list))
        },
        status(sessionID: string) {
          const session = result.session.get(sessionID)
          if (!session) return "idle"
          if (session.time.compacting) return "compacting"
          const messages = store.message[sessionID] ?? []
          const last = messages.at(-1)
          if (!last) return "idle"
          if (last.role === "user") return "working"
          return last.time.completed ? "idle" : "working"
        },
        async sync(sessionID: string) {
          onScreenSessionID = sessionID
          if (fullSyncedSessions.has(sessionID)) {
            // Viewed again: refresh recency so the cap never evicts the
            // session currently on screen.
            markRecent(sessionID)
            return
          }
          const syncing = syncingSessions.get(sessionID)
          if (syncing) return syncing
          const tracker = { messages: new Set<string>(), parts: new Set<string>() }
          hydratingSessions.set(sessionID, tracker)
          const task = (async () => {
            // P1-7：首屏只等 session + messages（渲染必需）；todo / diff 属补充信息，
            // 改为首屏渲染后再填，避免切换会话时多等两个往返（worker 冷启时尤其明显）。
            const [session, messages] = await Promise.all([
              sdk.client.session.get({ sessionID }, { throwOnError: true }),
              sdk.client.session.messages({ sessionID, limit: 100 }),
            ])
            setStore(
              produce((draft: SyncStore) => {
                const match = search(draft.session, sessionID, (s) => s.id)
                if (match.found) draft.session[match.index] = session.data!
                if (!match.found) draft.session.splice(match.index, 0, session.data!)
                const currentMessages = draft.message[sessionID] ?? []
                const infos = (messages.data ?? []).flatMap((message) => {
                  if (!tracker.messages.has(message.info.id)) return [message.info]
                  const current = currentMessages.find((item) => item.id === message.info.id)
                  return current ? [current] : []
                })
                infos.push(
                  ...currentMessages.filter(
                    (message) => tracker.messages.has(message.id) && !infos.some((item) => item.id === message.id),
                  ),
                )
                infos.sort(compareMessage)
                const removed = infos.slice(0, -100)
                const visible = infos.slice(-100)
                const visibleIDs = new Set(visible.map((message) => message.id))
                for (const message of messages.data ?? []) {
                  if (!visibleIDs.has(message.info.id)) {
                    delete draft.part[message.info.id]
                    continue
                  }
                  const currentParts = draft.part[message.info.id] ?? []
                  const parts = message.parts.flatMap((part) => {
                    const current = currentParts.find((item) => item.id === part.id)
                    if (tracker.parts.has(part.id)) return current ? [current] : []
                    if (
                      current &&
                      (part.type === "text" || part.type === "reasoning") &&
                      (current.type === "text" || current.type === "reasoning") &&
                      part.text.length === 0 &&
                      current.text.length > 0
                    ) {
                      return [current]
                    }
                    return [part]
                  })
                  parts.push(
                    ...currentParts.filter(
                      (part) => tracker.parts.has(part.id) && !parts.some((item) => item.id === part.id),
                    ),
                  )
                  draft.part[message.info.id] = parts
                }
                for (const message of removed) delete draft.part[message.id]
                draft.message[sessionID] = visible
              }),
            )
            fullSyncedSessions.add(sessionID)
            markRecent(sessionID)
            pruneHydratedSessions()
            // P1-7：补充信息（todo / diff）不阻塞首屏。失败则撤销「完整同步」标记，
            // 让下次切回时重试，避免 todo/diff 永久空白。
            void Promise.all([
              sdk.client.session.todo({ sessionID }),
              sdk.client.session.diff({ sessionID }),
            ])
              .then(([todo, diff]) => {
                setStore(
                  produce((draft: SyncStore) => {
                    draft.todo[sessionID] = todo.data ?? []
                    const cappedDiff = capDiffByBytes(diff.data ?? [])
                    draft.session_diff[sessionID] = cappedDiff.diff
                    draft.session_diff_dropped[sessionID] = cappedDiff.dropped
                  }),
                )
              })
              .catch(() => {
                fullSyncedSessions.delete(sessionID)
              })
          })().finally(() => {
            syncingSessions.delete(sessionID)
            hydratingSessions.delete(sessionID)
          })
          syncingSessions.set(sessionID, task)
          return task
        },
      },
      bootstrap,
      // 立即排空待刷的流式增量（对齐 pi-tui 的 requestImmediateRender）。
      // 注意：**不得在输入框 onKeyDown 里同步调用**——它会写 solid store 并触发重渲染，
      // 打断 Textarea 的按键处理，表现为「按键被吞、输入 / 不弹斜杠命令」（已实测回归）。
      // 需要抢占时请挂到输入内容变更后的 queueMicrotask，或渲染前的安全时机。
      flushPendingDeltas: () => deltaFlush.flushNow(),
    }
    return result
  },
})
