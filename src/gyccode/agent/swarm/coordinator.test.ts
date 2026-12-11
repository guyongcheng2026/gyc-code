// G3 队内消息回执语义：SendMessage 可确认（delivered/processed/rejected）
import { describe, expect, it } from "bun:test"
import { ackMessage, isAcked, makeMessage } from "./coordinator"

describe("swarm 消息回执", () => {
  it("构造任务消息并可生成 processed 回执", () => {
    const msg = makeMessage({ id: "m1", from: "lead", to: "impl", kind: "task", content: "改登录模块" })
    expect(msg.kind).toBe("task")
    const ack = ackMessage(msg, "processed", "已完成", 1000)
    expect(ack.messageId).toBe("m1")
    expect(ack.status).toBe("processed")
    expect(ack.at).toBe(1000)
    expect(ack.note).toBe("已完成")
  })

  it("isAcked 按状态等级判断（processed >= delivered）", () => {
    const msg = makeMessage({ id: "m2", from: "lead", to: "rev", kind: "question", content: "?" })
    const delivered = ackMessage(msg, "delivered")
    expect(isAcked(msg, [delivered], "delivered")).toBe(true)
    expect(isAcked(msg, [delivered], "processed")).toBe(false)
    const processed = ackMessage(msg, "processed")
    expect(isAcked(msg, [delivered, processed], "processed")).toBe(true)
  })

  it("rejected 回执不视为已投递", () => {
    const msg = makeMessage({ id: "m3", from: "a", to: "b", kind: "result", content: "r" })
    const rejected = ackMessage(msg, "rejected", "被拒绝")
    expect(isAcked(msg, [rejected], "delivered")).toBe(false)
  })

  it("其他消息的回执不影响本消息判断", () => {
    const a = makeMessage({ id: "a1", from: "x", to: "y", kind: "task", content: "t" })
    const b = makeMessage({ id: "b1", from: "x", to: "y", kind: "task", content: "t" })
    const ackA = ackMessage(a, "processed")
    expect(isAcked(a, [ackA], "processed")).toBe(true)
    expect(isAcked(b, [ackA], "delivered")).toBe(false)
  })
})
