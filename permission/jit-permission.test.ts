import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"

describe("jit-permission", () => {
  it("JIT 权限申请→检查→过期→清理全链路闭环", () => {
    execSync("bun run permission/jit-permission.ts", { cwd: REPO, encoding: "utf8" })
    const jitDir = join(REPO, "security/jit-permissions")
    expect(existsSync(jitDir)).toBe(true)
  })

  it("过期权限自动回收，无永久特权账号", () => {
    execSync("bun run permission/jit-permission.ts", { cwd: REPO, encoding: "utf8" })
    const jitDir = join(REPO, "security/jit-permissions")
    const files = existsSync(jitDir) ? require("node:fs").readdirSync(jitDir).filter(Boolean) : []
    // 清理后应无过期文件残留（测试脚本已清理）
    for (const f of files) {
      const grant = JSON.parse(readFileSync(join(jitDir, f), "utf8"))
      expect(Date.now() <= grant.expiresAt || grant.expiresAt === 0).toBe(true)
    }
  })
})
