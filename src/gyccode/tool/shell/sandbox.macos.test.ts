// C2 macOS seatbelt 策略：默认拒绝写与网络，仅放行工作目录与临时目录
import { describe, expect, it } from "bun:test"
import { seatbeltProfile } from "./sandbox.macos"

describe("macOS seatbelt 沙箱策略", () => {
  it("拒绝写与网络，放行工作目录与临时目录", () => {
    const profile = seatbeltProfile({ cwd: "/Users/dev/proj" })
    expect(profile).toContain("(deny file-write*)")
    expect(profile).toContain("(deny network*)")
    expect(profile).toContain('(subpath "/Users/dev/proj")')
    expect(profile).toContain('(subpath "/tmp")')
    expect(profile).toContain('(subpath "/private/tmp")')
  })

  it("工作目录中的双引号被转义，避免策略注入", () => {
    const profile = seatbeltProfile({ cwd: '/Users/dev/a"b' })
    expect(profile).toContain('a\\"b')
  })

  it("反斜杠统一为正斜杠", () => {
    const profile = seatbeltProfile({ cwd: "C:\\proj\\x" })
    expect(profile).toContain("C:/proj/x")
  })
})
