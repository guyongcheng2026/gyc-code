// B6：轻量级定时任务调度器。支持基于间隔毫秒数的周期任务，提供任务注册、
// 列表与删除。不引入新依赖，基于 setInterval 实现，适合轻量级后台调度场景。
import { Context, Effect, Layer } from "effect"
import * as Ref from "effect/Ref"

export interface CronJob {
  readonly id: string
  readonly intervalMs: number
  readonly callback: () => void
  readonly nextRun: number
  readonly enabled: boolean
}

interface Interface {
  readonly register: (input: { intervalMs: number; callback: () => void }) => Effect.Effect<string>
  readonly list: () => Effect.Effect<ReadonlyArray<CronJob>>
  readonly remove: (id: string) => Effect.Effect<void>
  readonly enable: (id: string) => Effect.Effect<void>
  readonly disable: (id: string) => Effect.Effect<void>
}

class Service extends Context.Service<Service, Interface>()("@gyccode/Cron") {}

const jobs = Ref.make<Map<string, CronJob>>(new Map())
let timer: NodeJS.Timeout | null = null

const ensureTimer = (ref: Ref.Ref<Map<string, CronJob>>) => {
  if (timer) return
  timer = setInterval(() => {
    const now = Date.now()
    void Effect.gen(function* () {
      const m = yield* Ref.get(ref)
      for (const job of m.values()) {
        if (!job.enabled) continue
        if (now >= job.nextRun) {
          try {
            job.callback()
          } catch {
            // 任务回调异常不影响调度器
          }
          yield* Ref.update(ref, (m) => {
            const next = new Map(m)
            const j = next.get(job.id)
            if (j) next.set(job.id, { ...j, nextRun: now + j.intervalMs })
            return next
          })
        }
      }
    }).pipe(Effect.orDie)
  }, 1000)
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const ref = yield* jobs

    const register = (input: { intervalMs: number; callback: () => void }) =>
      Effect.gen(function* () {
        const id = `cron_${Date.now()}_${Math.random().toString(36).slice(2)}`
        const now = Date.now()
        const job: CronJob = {
          id,
          intervalMs: input.intervalMs,
          callback: input.callback,
          nextRun: now + input.intervalMs,
          enabled: true,
        }
        const current = yield* Ref.get(ref)
        const next = new Map(current)
        next.set(id, job)
        yield* Ref.set(ref, next)
        ensureTimer(ref)
        return id
      })

    const list = () =>
      Effect.gen(function* () {
        const m = yield* Ref.get(ref)
        return Array.from(m.values())
      })

    const remove = (id: string) =>
      Ref.update(ref, (m) => {
        const next = new Map(m)
        next.delete(id)
        return next
      })

    const enable = (id: string) =>
      Ref.update(ref, (m) => {
        const next = new Map(m)
        const j = next.get(id)
        if (j) next.set(id, { ...j, enabled: true })
        return next
      })

    const disable = (id: string) =>
      Ref.update(ref, (m) => {
        const next = new Map(m)
        const j = next.get(id)
        if (j) next.set(id, { ...j, enabled: false })
        return next
      })

    return { register, list, remove, enable, disable }
  }),
)

export { Service, layer }

