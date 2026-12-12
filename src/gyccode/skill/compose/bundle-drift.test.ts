// 治理：bundle.gen.ts 与 .bundle 源不得静默漂移
import { describe, expect, it } from "bun:test"
import path from "node:path"

const script = path.resolve(import.meta.dir, "../../../../scripts/gen-compose-bundle.mjs")

describe("compose bundle 一致性", () => {
  it("--check 通过（生成物与 .bundle 源一致）", () => {
    const proc = Bun.spawnSync({ cmd: ["node", script, "--check"], stdout: "pipe", stderr: "pipe" })
    const detail = `${proc.stdout.toString()}\n${proc.stderr.toString()}`
    expect(proc.exitCode).toBe(0)
    expect(detail).toContain("一致")
  })
})
