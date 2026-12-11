// D1：OTLP 指标收集器。提供轻量级计数器，记录关键服务指标（LLM 调用、工具执行、错误等），
// 并以 Prometheus 文本格式导出，供 OTLP/监控系统抓取。不引入新依赖，基于 effect/Ref 实现。
import { Context, Effect, Layer } from "effect"
import * as Ref from "effect/Ref"

export interface Interface {
  readonly increment: (name: string, value?: number) => Effect.Effect<void>
  readonly getAll: () => Effect.Effect<ReadonlyArray<{ readonly name: string; readonly value: number }>>
  readonly toPrometheusText: () => Effect.Effect<string>
}

export class Service extends Context.Service<Service, Interface>()("@gyccode/Metrics") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const ref = yield* Ref.make<Map<string, number>>(new Map())

    const increment = (name: string, value: number = 1) =>
      Effect.gen(function* () {
        const m = yield* Ref.get(ref)
        const next = new Map(m)
        next.set(name, (m.get(name) ?? 0) + value)
        yield* Ref.set(ref, next)
      })

    const getAll = () =>
      Effect.gen(function* () {
        const m = yield* Ref.get(ref)
        return Array.from(m.entries()).map(([name, value]) => ({ name, value }))
      })

    const toPrometheusText = () =>
      Effect.gen(function* () {
        const m = yield* Ref.get(ref)
        const lines: string[] = []
        for (const [name, value] of m.entries()) {
          const safeName = name.replace(/[^a-zA-Z0-9_:]/g, "_")
          lines.push(`# HELP ${safeName} gyccode metric ${safeName}`)
          lines.push(`# TYPE ${safeName} counter`)
          lines.push(`${safeName} ${value}`)
        }
        return lines.join("\n")
      })

    return { increment, getAll, toPrometheusText }
  }),
)

export { layer }

