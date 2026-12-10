import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { Service, layer } from "./index"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionID } from "@/session/schema"
import { Config } from "@/config/config"
import { PermissionV1 } from "@gyccode/core/v1/permission"
import { Service as PermissionSavedService } from "@gyccode/core/permission/saved"
import type { PermissionMode } from "./modes"

const eventsStub = { publish: () => Effect.void, listen: () => Effect.void } as never
const stubLayer = Layer.succeed(EventV2Bridge.Service, eventsStub)
const savedStub = Layer.succeed(PermissionSavedService, {
  list: () => Effect.succeed([]),
  add: () => Effect.void,
  remove: () => Effect.void,
} as never)

// Config.Service 的全部接口方法；仅 get 被 ask() 读取，其余为 no-op 桩。
function configLayer(requireApproval: boolean) {
  const info: any = { experimental: { requireApproval } }
  const config: any = {
    get: () => Effect.succeed(info),
    getGlobal: () => Effect.succeed(info),
    getConsoleState: () => Effect.succeed(undefined),
    update: () => Effect.void,
    updateGlobal: () => Effect.succeed({ info: {} as any, changed: false }),
    invalidate: () => Effect.void,
    directories: () => Effect.succeed([]),
    waitForDependencies: () => Effect.void,
  }
  return Layer.succeed(Config.Service, config)
}

function testLayer(requireApproval: boolean) {
  return layer.pipe(
    Layer.provide(stubLayer),
    Layer.provide(configLayer(requireApproval)),
    Layer.provide(savedStub),
  )
}

function askInput(overrides: Partial<PermissionV1.AskInput> = {}): PermissionV1.AskInput {
  return {
    sessionID: SessionID.make("ses_esc"),
    permission: "edit",
    patterns: ["src/**"],
    metadata: {},
    always: ["src/**"],
    ruleset: [],
    ...overrides,
  }
}

const withService = <A, E>(
  program: Effect.Effect<A, E, Service>,
  requireApproval: boolean,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(program.pipe(Effect.provide(testLayer(requireApproval)))) as Effect.Effect<
      A,
      E,
      never
    >,
  )

async function askAndSettle(
  input: PermissionV1.AskInput,
  mode: PermissionMode,
  requireApproval: boolean,
) {
  return withService(
    Effect.gen(function* () {
      const service = yield* Service
      yield* service.setMode(mode)
      const fiber = yield* Effect.forkScoped(service.ask(input))
      yield* Effect.sleep("10 millis")
      const pending = yield* service.list()
      if (pending.length > 0) return { pending, exit: undefined }
      return { pending, exit: yield* Fiber.await(fiber) }
    }) as Effect.Effect<
      { pending: ReadonlyArray<PermissionV1.Request>; exit: Exit.Exit<void, unknown> | undefined },
      unknown,
      Service
    >,
    requireApproval,
  )
}

describe("Permission escalate（requireApproval，T12）", () => {
  it("requireApproval 开启：bypassPermissions 下 dangerous（bash）被升级为询问，不再直通", async () => {
    const { pending, exit } = await askAndSettle(
      askInput({ permission: "bash", patterns: ["ls"], always: ["ls"] }),
      "bypassPermissions",
      true,
    )
    expect(pending.length).toBeGreaterThan(0)
    expect(exit).toBeUndefined()
  })

  it("requireApproval 开启：用户显式 deny 规则仍优先于模式放行，不被 requireApproval 覆盖", async () => {
    const { pending, exit } = await askAndSettle(
      askInput({
        permission: "bash",
        patterns: ["ls"],
        always: ["ls"],
        ruleset: [{ permission: "bash", pattern: "ls", action: "deny" }],
      }),
      "bypassPermissions",
      true,
    )
    expect(pending).toHaveLength(0)
    expect(exit).toBeDefined()
    expect(Exit.isFailure(exit!)).toBe(true)
    expect(Exit.isFailure(exit!) ? Cause.squash(exit!.cause) : undefined).toBeInstanceOf(
      PermissionV1.DeniedError,
    )
  })

  it("requireApproval 关闭（默认）：bypassPermissions 下 dangerous（bash）仍直通，行为不变", async () => {
    const { pending, exit } = await askAndSettle(
      askInput({ permission: "bash", patterns: ["ls"], always: ["ls"] }),
      "bypassPermissions",
      false,
    )
    expect(pending).toHaveLength(0)
    expect(exit).toBeDefined()
    expect(Exit.isSuccess(exit!)).toBe(true)
  })
})
