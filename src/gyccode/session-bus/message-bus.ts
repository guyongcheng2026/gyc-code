// P2-2 跨会话消息（对标 Claude Code ListAgents / SendMessage）：
// 基于 <root>/session-bus/<agent>.jsonl 的轻量消息总线——跨进程、跨会话可用，
// 不依赖常驻服务；每个会话一个 append-only 收件箱文件。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs"
import path from "node:path"

export type SessionMessage = {
  id: string
  from: string
  to: string
  content: string
  createdAt: number
  readAt?: number
}

const SAFE_ID = /^[A-Za-z0-9_.-]{1,128}$/

export function createSessionBus(root: string) {
  const dir = path.join(root, "session-bus")
  const inboxFile = (agent: string) => path.join(dir, `${agent}.jsonl`)

  const assertId = (value: string, label: string) => {
    if (!SAFE_ID.test(value)) throw new Error(`${label} 非法：${value}`)
  }

  const readAll = (agent: string): SessionMessage[] => {
    const file = inboxFile(agent)
    if (!existsSync(file)) return []
    const out: SessionMessage[] = []
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue
      try {
        const parsed = JSON.parse(line) as SessionMessage
        if (parsed && typeof parsed.id === "string" && typeof parsed.content === "string") out.push(parsed)
      } catch {
        // 单行损坏不影响其余消息
      }
    }
    return out
  }

  const writeAll = (agent: string, messages: SessionMessage[]): void => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(inboxFile(agent), messages.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8")
  }

  // 审查修复：跨进程文件锁（O_EXCL 锁文件 + 短自旋），
  // 让 send 的 append 与 markRead 的读改写互斥，避免重写窗口丢消息。
  const sleep = (ms: number) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  }
  const withLock = <T>(agent: string, fn: () => T): T => {
    const lock = `${inboxFile(agent)}.lock`
    let acquired = false
    for (let attempt = 0; attempt < 50 && !acquired; attempt += 1) {
      try {
        writeFileSync(lock, String(process.pid), { flag: "wx" })
        acquired = true
      } catch {
        // 审查修复：stale lock 清理——持锁超过 30s 视为进程崩溃残留，直接回收重试
        try {
          if (Date.now() - statSync(lock).mtimeMs > 30_000) rmSync(lock, { force: true })
        } catch {
          // 锁已被其他进程释放
        }
        sleep(10)
      }
    }
    if (!acquired) throw new Error(`收件箱 ${agent} 正忙（锁超时）`)
    try {
      return fn()
    } finally {
      try {
        rmSync(lock, { force: true })
      } catch {
        // 锁文件已被清理
      }
    }
  }

  // 内部裁剪（锁内执行）：调用方必须确保不在 withLock 内调用，锁不可重入。
  const pruneInbox = (agent: string, options?: { maxMessages?: number; maxAgeMs?: number }): number => {
    assertId(agent, "agent")
    const maxMessages = options?.maxMessages ?? 2000
    const maxAgeMs = options?.maxAgeMs ?? 30 * 24 * 60 * 60 * 1000
    return withLock(agent, () => {
      const all = readAll(agent)
      if (all.length === 0) return 0
      const cutoff = Date.now() - maxAgeMs
      const kept = all.filter((message) => message.createdAt >= cutoff).slice(-maxMessages)
      const removed = all.length - kept.length
      if (removed > 0) writeAll(agent, kept)
      return removed
    })
  }

  return {
    /**
     * 审查修复：回收超期/超量消息（默认保留 30 天、单箱 2000 条），
     * 避免 JSONL 收件箱无上限增长拖慢读取与占用磁盘。
     */
    prune(agent: string, options?: { maxMessages?: number; maxAgeMs?: number }): number {
      return pruneInbox(agent, options)
    },

    /** 列出总线中存在的会话（有收件箱或发过消息者）。 */
    listAgents(): string[] {
      if (!existsSync(dir)) return []
      return readdirSync(dir)
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => f.slice(0, -6))
        .sort()
    },

    /** 发送一条消息到目标会话收件箱（append-only）。 */
    send(input: { from: string; to: string; content: string; id?: string }): SessionMessage {
      assertId(input.from, "from")
      assertId(input.to, "to")
      const message: SessionMessage = {
        id: input.id ?? `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        from: input.from,
        to: input.to,
        content: input.content,
        createdAt: Date.now(),
      }
      mkdirSync(dir, { recursive: true })
      const count = withLock(input.to, () => {
        appendFileSync(inboxFile(input.to), JSON.stringify(message) + "\n", "utf8")
        return readAll(input.to).length
      })
      // 审查修复：每累计 500 条自动裁剪一次（锁外调用，避免重入死锁）
      if (count > 0 && count % 500 === 0) {
        try {
          pruneInbox(input.to)
        } catch {
          // 裁剪失败不影响消息投递
        }
      }
      return message
    },

    /** 读取收件箱（默认全部；unreadOnly 只看未读）。 */
    inbox(agent: string, options?: { unreadOnly?: boolean }): SessionMessage[] {
      assertId(agent, "agent")
      const all = readAll(agent)
      return options?.unreadOnly ? all.filter((m) => m.readAt === undefined) : all
    },

    /** 标记已读，返回标记条数。 */
    markRead(agent: string, ids: readonly string[]): number {
      assertId(agent, "agent")
      // 读改写全程持锁：避免重写期间其他进程 append 的消息被覆盖丢失
      return withLock(agent, () => {
        const all = readAll(agent)
        const wanted = new Set(ids)
        let count = 0
        const now = Date.now()
        for (const message of all) {
          if (message.readAt === undefined && wanted.has(message.id)) {
            message.readAt = now
            count += 1
          }
        }
        if (count > 0) writeAll(agent, all)
        return count
      })
    },
  }
}

export type SessionBus = ReturnType<typeof createSessionBus>
