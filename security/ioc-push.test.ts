import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("ioc-push", () => {
  it("生成 IOC 分发报告，IOC 推送至安全设备", () => {
    execSync("bun run security/ioc-push.mjs", { cwd: REPO, encoding: "utf8" })
    const outPath = join(REPO, "security/ioc-push-result.json")
    expect(existsSync(outPath)).toBe(true)
    const report = JSON.parse(readFileSync(outPath, "utf8"))
    expect(report.iocCount).toBeGreaterThan(0)
    expect(report.targetCount).toBeGreaterThan(0)
    expect(report.pushResultCount).toBe(report.iocCount * report.targetCount)
    expect(report.avgPushDelayMs).toBeLessThanOrEqual(60000) // ≤1 分钟
  })

  it("每个 IOC 都有推送记录", () => {
    execSync("bun run security/ioc-push.mjs", { cwd: REPO, encoding: "utf8" })
    const report = JSON.parse(readFileSync(join(REPO, "security/ioc-push-result.json"), "utf8"))
    for (const push of report.pushes) {
      expect(push.target).toBeDefined()
      expect(push.status).toBe("pushed")
      expect(push.pushedAt).toBeDefined()
    }
  })
})
