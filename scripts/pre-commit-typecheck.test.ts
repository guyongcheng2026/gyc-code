import { describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
  buildIncrementalTsconfig,
  filterStagedDiagnostics,
  MIN_FULL_TYPECHECK_FREE_MEM_MB,
  runIncrementalTypecheck,
  shouldDowngradeTypecheck,
  // @ts-expect-error .githooks 下是 .mjs 脚本，仓库不为其提供类型声明
} from "../.githooks/pre-commit-checks.mjs"

// 提交前类型门禁的内存自适应降级。
//
// 背景：本机 3.9GB 物理内存 / 7.9GB 提交上限，全量 tsc --noEmit 会被系统
// 提交上限直接掐死（Windows errno=1455，node/tsgo 进程启动即失败），表现为
// 「怎么都提交不进去」而非任何类型错误。降级为「只检查暂存区文件」后，
// 类型图规模从全项目收敛到暂存文件及其依赖，内存占用回到可接受区间。

describe("类型门禁的内存降级判定", () => {
  it("可用内存低于阈值时降级", () => {
    expect(shouldDowngradeTypecheck(MIN_FULL_TYPECHECK_FREE_MEM_MB - 1)).toBe(true)
    expect(shouldDowngradeTypecheck(512)).toBe(true)
  })

  it("可用内存达到阈值时走全量", () => {
    expect(shouldDowngradeTypecheck(MIN_FULL_TYPECHECK_FREE_MEM_MB)).toBe(false)
    expect(shouldDowngradeTypecheck(MIN_FULL_TYPECHECK_FREE_MEM_MB + 1024)).toBe(false)
  })

  it("可用内存读数异常时不降级（避免把真实类型错误挡在门外）", () => {
    expect(shouldDowngradeTypecheck(Number.NaN)).toBe(false)
    expect(shouldDowngradeTypecheck(Number.POSITIVE_INFINITY)).toBe(false)
  })

  it("阈值可注入", () => {
    expect(shouldDowngradeTypecheck(1500, 1024)).toBe(false)
    expect(shouldDowngradeTypecheck(1500, 2048)).toBe(true)
  })
})

describe("降级门禁的诊断归属过滤", () => {
  // 背景：include 闭包会把未暂存文件（schema.gen.ts / migration 等存量类型债）
  // 拉进编译，tsc exit code 无法区分错误归属；不过滤则任何 src 提交都会被
  // 存量债务拦下（2026-12-29：312 条闭包债务卡死渲染器修复提交）。
  const STAGED = ["src/tui/component/prompt/index.tsx"]

  it("仅闭包债务（无暂存文件诊断）时 stagedCount 为 0", () => {
    const r = filterStagedDiagnostics(
      {
        code: 2,
        out: [
          "src/core/database/schema.gen.ts(15,21): error TS2345: Argument of type 'string' is not assignable to parameter of type 'SQLWrapper<unknown>'.",
          "src/tui/component/dialog-skill.tsx(38,43): error TS7006: Parameter 'skill' implicitly has an 'any' type.",
        ].join("\n"),
        err: "",
      },
      STAGED,
    )
    expect(r.stagedCount).toBe(0)
    expect(r.otherCount).toBe(2)
    expect(r.stagedLines).toEqual([])
  })

  it("暂存文件自身的 error 被拦下并按行展示", () => {
    const r = filterStagedDiagnostics(
      {
        code: 2,
        out: [
          "src/core/database/schema.gen.ts(15,21): error TS2345: string not assignable to SQLWrapper<unknown>.",
          "src/tui/component/prompt/index.tsx(272,9): error TS2339: Property 'markDirty' does not exist on type 'Readonly<Layout>'.",
        ].join("\n"),
        err: "",
      },
      STAGED,
    )
    expect(r.stagedCount).toBe(1)
    expect(r.otherCount).toBe(1)
    expect(r.stagedLines[0]).toContain("prompt/index.tsx(272,9)")
  })

  it("路径归一化：反斜杠与 ./ 前缀仍能命中暂存列表", () => {
    const r = filterStagedDiagnostics(
      {
        code: 2,
        out: ".\\src\\tui\\component\\prompt\\index.tsx(10,5): error TS7006: Parameter 'x' implicitly has an 'any' type.",
        err: "",
      },
      STAGED,
    )
    expect(r.stagedCount).toBe(1)
  })

  it("stderr 里的诊断同样解析（tsc 崩溃输出走 stderr）", () => {
    const r = filterStagedDiagnostics({ code: 1, out: "", err: "src/tui/component/prompt/index.tsx(1,1): error TS1005: boom" }, STAGED)
    expect(r.stagedCount).toBe(1)
  })

  it("非 error 诊断（warning）与普通文本不计数", () => {
    const r = filterStagedDiagnostics(
      {
        code: 0,
        out: "src/tui/component/prompt/index.tsx(3,1): warning TS6133: unused\nsrc/tui/component/prompt/index.tsx is up to date",
        err: "",
      },
      STAGED,
    )
    expect(r.stagedCount).toBe(0)
    expect(r.otherCount).toBe(0)
  })
})

describe("增量类型门禁的临时配置", () => {
  it("只 include 暂存文件，且继承主 tsconfig", () => {
    const config = JSON.parse(
      buildIncrementalTsconfig(["src/tui/util/target-fps.ts", "src/tui/app.tsx"]),
    )
    expect(config.extends).toBe("./tsconfig.json")
    expect(config.include).toEqual(["./src/tui/util/target-fps.ts", "./src/tui/app.tsx"])
  })

  it("路径分隔符统一为正斜杠（Windows 上 tsconfig 也用正斜杠）", () => {
    const config = JSON.parse(buildIncrementalTsconfig(["src\\tui\\app.tsx"]))
    expect(config.include).toEqual(["./src/tui/app.tsx"])
  })
})

describe("增量类型门禁的执行", () => {
  it("临时配置在检查期间存在、检查后被清理", () => {
    const root = join(tmpdir(), "gyc-precommit-mem-test")
    mkdirSync(root, { recursive: true })
    const project = "tsconfig.precommit-inc.json"
    let seen: string | undefined
    let configDuringRun: string | undefined

    const result = runIncrementalTypecheck(root, ["src/tui/app.tsx"], {
      runTypecheck: (_root: string, proj: string) => {
        seen = proj
        const path = join(root, proj)
        configDuringRun = existsSync(path) ? readFileSyncSafe(path) : undefined
        return { code: 0, out: "", err: "" }
      },
    })

    expect(result.code).toBe(0)
    expect(seen).toBe(project)
    expect(configDuringRun).toBeDefined()
    expect(JSON.parse(configDuringRun!).include).toEqual(["./src/tui/app.tsx"])
    // 检查结束后不得留下临时文件（否则会污染工作区与 git status）
    expect(existsSync(join(root, project))).toBe(false)
  })

  it("检查失败时同样清理临时配置", () => {
    const root = join(tmpdir(), "gyc-precommit-mem-test-fail")
    mkdirSync(root, { recursive: true })
    const project = "tsconfig.precommit-inc.json"
    const result = runIncrementalTypecheck(root, ["src/tui/app.tsx"], {
      runTypecheck: () => ({ code: 2, out: "boom", err: "" }),
    })
    expect(result.code).toBe(2)
    expect(existsSync(join(root, project))).toBe(false)
  })

  it("不残留 exit 监听器（长驻进程反复调用不得泄漏）", () => {
    const root = join(tmpdir(), "gyc-precommit-mem-test-listener")
    mkdirSync(root, { recursive: true })
    const before = process.listenerCount("exit")
    runIncrementalTypecheck(root, ["src/tui/app.tsx"], {
      runTypecheck: () => ({ code: 0, out: "", err: "" }),
    })
    expect(process.listenerCount("exit")).toBe(before)
  })

  it("进程直接退出时兜底清理临时配置（finally 不会执行）", () => {
    const root = join(tmpdir(), "gyc-precommit-mem-test-exit")
    mkdirSync(root, { recursive: true })
    const project = "tsconfig.precommit-inc.json"
    const moduleUrl = new URL("../.githooks/pre-commit-checks.mjs", import.meta.url).href
    const script = `
import { runIncrementalTypecheck } from ${JSON.stringify(moduleUrl)}
import { writeFileSync } from "node:fs"
runIncrementalTypecheck(${JSON.stringify(root)}, ["a.ts"], {
  runTypecheck: () => {
    writeFileSync(${JSON.stringify(join(root, project))}, "stale")
    process.exit(0)
  },
})
`
    const proc = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" })
    expect(existsSync(join(root, project))).toBe(false)
    expect(proc.status).toBe(0)
  })
})

function readFileSyncSafe(path: string): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require("node:fs").readFileSync(path, "utf8")
}
