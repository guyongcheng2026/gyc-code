import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

/**
 * P0-2 goal 闭环回归：判官 fail 裁决的 reason 必须回灌进对话（合成 assistant
 * 尾注 part），而不是只发 TUI 事件。与 prompt-max-steps.test.ts 同理，主循环
 * 位于 2000+ 行 Effect.gen 内、无独立可调用入口，故采用源码文本锚点断言，
 * 锁定关键结构存在；行为级覆盖见 goal.test.ts 的 decideGoalAction 分支测试。
 */

const PROMPT_SOURCE = readFileSync(path.join(import.meta.dir, "prompt.ts"), "utf8")

describe("P0-2 goal fail 裁决回灌", () => {
  it("fail 裁决理由经 sessions.updatePart 以 synthetic part 注入 assistant 消息", () => {
    expect(PROMPT_SOURCE).toContain("injectedGoalFeedback")
    expect(PROMPT_SOURCE).toMatch(
      /const\s+goalState\s*=\s*goal\.get\(sessionID\)[\s\S]*?sessions\s*\r?\n\s*\.updatePart\(\{[\s\S]*?synthetic:\s*true,/,
    )
  })

  it("注入按 reason 去重且跳过 error 裁决，防 judge 慢返回刷屏", () => {
    expect(PROMPT_SOURCE).toMatch(
      /injectedGoalFeedback\s*!==\s*verdict\.reason[\s\S]{0,200}?injectedGoalFeedback\s*=\s*verdict\.reason/,
    )
    expect(PROMPT_SOURCE).toMatch(/!verdict\.error/)
  })

  it("注入点位于 goal 分支收敛 break 之后，converged 路径不受影响", () => {
    const anchor = PROMPT_SOURCE.indexOf('yield* Effect.logInfo("goal converged"')
    const injection = PROMPT_SOURCE.indexOf("injectedGoalFeedback = verdict.reason")
    expect(anchor).toBeGreaterThan(-1)
    expect(injection).toBeGreaterThan(anchor)
  })
})
