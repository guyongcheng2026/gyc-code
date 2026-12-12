// H3 桌面版 MVP 启动器骨架：桌面壳只负责「启动 serve → 打开 WebView → 托盘托管」。
// 本模块承载可测试的纯逻辑（URL 构造 / 端口选择 / 健康检查判定）；
// Tauri 侧的窗口与托盘在 desktop/ 壳工程中实现（见 docs/DESKTOP-MVP.md）。

export type DesktopTarget = {
  host: string
  port: number
  password?: string
}

/** 构造桌面壳加载的本地地址；带密码时以 query 传递（仅本机回环使用）。 */
export function resolveDesktopUrl(target: DesktopTarget): string {
  const host = target.host || "127.0.0.1"
  const base = `http://${host}:${target.port}`
  if (!target.password) return base
  return `${base}/?password=${encodeURIComponent(target.password)}`
}

/**
 * 选择可用端口：优先 preferred；被占用则在其后 20 个端口中选第一个未占用者；
 * 全部占用则抛错（由调用方回退到系统分配）。
 */
export function pickPort(preferred: number, taken: ReadonlySet<number>): number {
  if (preferred < 1 || preferred > 65535) throw new Error(`非法端口：${preferred}`)
  if (!taken.has(preferred)) return preferred
  for (let offset = 1; offset <= 20; offset += 1) {
    const candidate = preferred + offset
    if (candidate <= 65535 && !taken.has(candidate)) return candidate
  }
  throw new Error(`端口 ${preferred} 及邻近 20 个端口均被占用`)
}

/** 健康检查响应判定：/api/health 返回 { healthy: true } 视为就绪。 */
export function isHealthy(payload: unknown): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { healthy?: unknown }).healthy === true
  )
}

/** 桌面壳退出时的清理顺序（供壳工程按序调用）。 */
export const SHUTDOWN_STEPS = ["stop-serve", "flush-state", "release-single-instance"] as const

/**
 * P2-6 启动编排：轮询健康检查直到就绪或超时。
 * check 抛错视为"尚未就绪"继续重试——serve 启动瞬间连接被拒是常态。
 */
export async function pollHealth(
  check: () => Promise<boolean>,
  options?: { timeoutMs?: number; intervalMs?: number; now?: () => number },
): Promise<{ ready: boolean; attempts: number }> {
  const timeoutMs = options?.timeoutMs ?? 10_000
  const intervalMs = options?.intervalMs ?? 250
  const now = options?.now ?? Date.now
  const started = now()
  let attempts = 0
  for (;;) {
    attempts += 1
    try {
      if (await check()) return { ready: true, attempts }
    } catch {
      // serve 尚未监听，继续重试
    }
    if (now() - started >= timeoutMs) return { ready: false, attempts }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}
