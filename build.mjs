import { build } from "bun"
import { spawnSync } from "node:child_process"
import { rmSync, cpSync, existsSync, readdirSync, readFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import os from "node:os"
import solidPlugin from "./scripts/bun-solid-plugin.ts"

// 目标运行时策略（统一 Node）：
// - 默认（GYC_RUNTIME 未设）：只构建 Node 目标 → dist/。TUI/--mini 也走
//   Node（OpenTUI 经 koffi 支持 Node 的 opentui.dll FFI），避免 Bun 常驻
//   内存回收不稳定（TUI 私有内存实测可达 1.6GB）。
// - 设 GYC_RUNTIME=bun：构建 Bun 目标 → dist/（回退到纯 Bun 运行）。
const runtime = process.env.GYC_RUNTIME ?? "node"

// 预处理仅父进程执行一次（子进程跳过，避免重复生成）。
if (process.env.GYCCODE_BUILD_CHILD !== "1") {
  // 构建前严格校验 opentui 补丁链。dist 会把 node_modules 里已打的补丁烘进产物，
  // 补丁未生效时打出来的 bundle 会静默失去稳定性防护 —— 2026-10-08 的 dist 就缺
  // orphan 空文本守卫（线上没有防护却毫无提示，排查时也看不出产物有问题）。
  // 这里以非 0 退出，把「静默产出无防护产物」变成「构建失败」。
  const patches = spawnSync(process.execPath, ["scripts/verify-opentui-patches.cjs", "--strict"], {
    stdio: "inherit",
    windowsHide: true,
  })
  if (patches.status !== 0) {
    console.error("[build] opentui 补丁链校验未通过：产物会失去稳定性防护，拒绝构建")
    process.exit(patches.status ?? 1)
  }

  // 构建前重新生成 compose 技能 bundle，保证运行产物与 .bundle 目录一致。
  const gen = spawnSync(process.execPath, ["scripts/gen-compose-bundle.mjs"], {
    stdio: "inherit",
    windowsHide: true,
  })
  if (gen.status !== 0) process.exit(gen.status ?? 1)

  // 构建 webapp 并生成内嵌 Web UI 清单（serveUIEffect 托管）。GYCCODE_SKIP_WEBAPP=1 可跳过。
  if (process.env.GYCCODE_SKIP_WEBAPP !== "1") {
    const web = spawnSync(process.execPath, ["scripts/build-webapp.mjs"], {
      stdio: "inherit",
      windowsHide: true,
    })
    if (web.status !== 0) process.exit(web.status ?? 1)
  }
}

// splitting 保持关闭（2026-09-29 重新评估，结论：不划算）
//
// 原始背景：2026-09-06 曾因 splitting 崩溃而关闭——LayerNode 依赖数组在
// 循环 import 下出现 undefined 元素，导致 Effect Layer 解析崩溃
// （Cannot read properties of undefined (reading 'name')）。
// 该崩溃**已不复现**（--version/--help/providers list/debug/run/tui 全部 exit 0，
// 崩溃特征串零命中），推测被后续修复顺带解决。
//
// 但开启 splitting 实测**仍是负收益**，故维持关闭：
//   体积：24.55MB → 16.61MB（−27%）
//   冷启动 --help：约 2060ms → 约 2660ms（**+28%，同机交错 A/B 六轮**）
// 原因：入口从 11.5MB 单文件变成 0.11MB 纯 loader，启动时须同步解析
// 279 个 chunk，loader 的模块解析开销远超省下的单文件解析时间。
// 另外 build 时打印的 "低内存模式" 提示说明 split 阶段本身吃内存，
// 与历史上 breakOutputIntoPieces 的 OOM panic（exit 3/9）同源。
//
// 如需开启：GYCCODE_BUILD_SPLITTING=1
const splitting = process.env.GYCCODE_BUILD_SPLITTING === "1"
if (!splitting) {
  console.log("[build] splitting=off（默认，实测开启后冷启动 +28%，见上方注释）")
}

const SHARED = {
  entrypoints: ["./src/gyccode/index.ts", "./src/cli/tui/worker.ts"],
  format: "esm",
  splitting,
  // 入口产物名固定为 dist/index.js + dist/worker.js：Bun 默认按「所有入口的公共
  // 父目录」还原目录结构，入口分处 src/gyccode 与 src/cli 时会变成
  // dist/gyccode/index.js，而 bin/gyc、scripts/install.sh、src/gyccode/gateway/reply.ts、
  // scripts/bench-cli.ts、scripts/measure-llm-latency.mjs、scripts/verify-tui.mjs 与
  // npm start 均按 dist/index.js 定位主产物——布局漂移会让 bin/gyc 静默回退 Bun
  // 源码模式（丢掉 V8 代码缓存与 heap 参数）。故显式扁平化入口命名。
  naming: { entry: "[name].[ext]" },
  // 构建期 define 注入（P2-3）：版本号以 package.json 为单一事实来源（消除
  // 双源漂移），并注入构建目标运行时标记供诊断（GYC_RUNTIME 已是构建参数）。
  // 注：GYCCODE_* 行为开关不走 define——它们是用户运行时环境变量
  // （effect/runtime-flags.ts），构建期固化会破坏运行时可配置语义。
  // Provider factory SDKs are externalized and resolved at runtime from
  // node_modules (installed alongside the CLI) or via Npm.add on-demand
  // install. This keeps dist slim: 25+ provider factories would otherwise each
  // be inlined with their dependency tree (~2.2MB each), bloating dist to
  // ~245MB. NOTE: `ai`, `@ai-sdk/provider`, `@ai-sdk/provider-utils` are CORE
  // runtime imports (static) and MUST stay inlined; only the *_factory* entry
  // packages are externalized.
  external: [
    "@opentui/core-*",
    "koffi",
    "@koromix/koffi-*",
    "jsonc-parser",
    // node-pty 是原生二进制（optional 依赖 @lydell/node-pty-win32-x64/conpty.node），
    // 打包进 dist 会破坏其内部 requireBinary 对原生模块的解析（PTY 500）。
    // external 化后 dist 运行时从 node_modules 解析（与 koffi 同模式）。
    "@lydell/node-pty",
    "@ai-sdk/amazon-bedrock",
    "@ai-sdk/anthropic",
    "@ai-sdk/azure",
    "@ai-sdk/google",
    "@ai-sdk/google-vertex",
    "@ai-sdk/openai",
    "@ai-sdk/openai-compatible",
    "@ai-sdk/xai",
    "@ai-sdk/mistral",
    "@ai-sdk/groq",
    "@ai-sdk/deepinfra",
    "@ai-sdk/cerebras",
    "@ai-sdk/cohere",
    "@ai-sdk/gateway",
    "@ai-sdk/togetherai",
    "@ai-sdk/perplexity",
    "@ai-sdk/vercel",
    "@openrouter/ai-sdk-provider",
    "venice-ai-sdk-provider",
    "ai-gateway-provider",
    "@aws-sdk/credential-providers",
    "google-auth-library",
    // ── external 的判据（2026-09-29 实测得出，勿凭直觉套用）──
    // external 把依赖从「打包期一次性解析」换成「运行时从 node_modules 解析」：
    //   · 启动路径上**不加载**的依赖 → 净收益（省体积、零运行时成本）
    //   · 启动路径上**会加载**的依赖 → 净损失（I/O 次数增加超过省下的解析时间）
    // 因此以下三项虽同为「动态 import」，却**刻意不** external：
    //   @npmcli/arborist、@npmcli/config —— npm-config.ts 顶部是静态 import，
    //     且 arborist 单独 require 约 4.9s；
    //   gitlab-ai-provider —— provider.ts:98 的工厂表在 Provider.list 时被遍历，
    //     实测单项 external 就让冷启动 +650ms（1230ms → 1880ms）。
    //
    // 反之，以下 OpenTelemetry 链路可以 external：otlp.ts:58
    // `if (!endpoint) return Layer.empty` —— 未配置端点时根本不 import，
    // 连带 otlp-transformer(870KB) 与 semantic-conventions(317KB) 不再进包。
    "@opentelemetry/exporter-trace-otlp-http",
    "@opentelemetry/sdk-trace-base",
    "@opentelemetry/sdk-trace-node",
    "@opentelemetry/context-async-hooks",
    "@effect/opentelemetry",
    // 注意：@silvia-odwyer/photon-node **不可** external。
    // 实测 external 后 CLI 直接崩溃：ERR_MODULE_NOT_FOUND
    // Cannot find package '__wbindgen_placeholder__'。
    // 原因：photon.ts:2 用 `with { type: "file" }` 把 wasm 导入为路径字符串，
    // 而 wasm-bindgen 胶水代码与该路径存在隐式耦合——external 后路径语义
    // 被打包器改写，wasm 初始化找不到模块。体积（1.79MB）只能接受。
  ],
  define: {
    GYCCODE_VERSION: JSON.stringify(JSON.parse(readFileSync("package.json", "utf-8")).version),
    GYCCODE_CHANNEL: JSON.stringify(process.env.GYCCODE_CHANNEL || "local"),
    GYCCODE_BUILD_TARGET: JSON.stringify(runtime),
  },
  plugins: [solidPlugin],
  minify: true,
}

// 低内存提示：可用物理内存 <1.2GB 时 Bun 打包器可能 OOM panic（exit 3/9）。
const lowMemAuto = os.freemem() < 1.2 * 1024 * 1024 * 1024
if (lowMemAuto && process.env.GYCCODE_BUILD_CHILD === "1") {
  console.log(`[build] 低内存模式（自动触发：可用 ${Math.round(os.freemem() / 1024 / 1024)}MB < 1.2GB）：dist 体积将增大`)
}

// 构建到临时目录（dist.tmp），成功后原子替换旧 dist：
// 1) 全新临时目录天然无多轮构建残留（曾致 dist 虚高 54MB/985 文件，原先靠先 rmSync 解决）；
// 2) 构建失败时旧 dist 保持可用，避免"先清空后构建"导致 dist 丢失的雪崩
//    （2026-09-06 TUI 故障：node-fetch 损坏 → 构建失败 → dist 被清空 → bin/gyc 回退 Bun 源码模式瘫痪）。
async function buildOnce(targetRuntime, outdir) {
  const tmpOutdir = outdir + ".tmp"
  rmSync(tmpOutdir, { recursive: true, force: true })
  try {
    await build({
      ...SHARED,
      outdir: tmpOutdir,
      target: targetRuntime === "node" ? "node" : "bun",
      // bun 目标附加 "bun" 条件：@opentui/* 等包在 Bun 下解析 bun 版产物
      // （与 dev 命令 --conditions=browser 的行为一致，bun 条件是 Bun 默认附加）。
      conditions: targetRuntime === "node" ? ["node", "browser"] : ["browser", "bun"],
    })
    // 复制 @opentui/core 运行时依赖的 parser.worker.js 和 assets 目录
    // OpenTUI 通过 new URL("./parser.worker.js", import.meta.url) 动态加载，
    // 不经过打包器，构建时需显式复制到 dist 根目录。
    copyOpentuiAssets(tmpOutdir)
    // 写运行时标记，供 bin/gyc 按运行时选择产物（node 目标由 Node 直跑，bun 目标由 Bun 进程内加载）。
    await Bun.write(process.cwd() + `/${tmpOutdir}/RUNTIME`, runtime)
  } catch (e) {
    // 构建失败：清理半成品临时目录，旧 dist 原样保留
    rmSync(tmpOutdir, { recursive: true, force: true })
    throw e
  }
  // 原子替换：Windows renameSync 要求目标不存在，先删旧 dist 再 rename
  // （中间窗口仅微秒级，远小于"先清空后构建"的整个构建时长）
  rmSync(outdir, { recursive: true, force: true })
  try {
    renameSync(tmpOutdir, outdir)
  } catch {
    // Windows 下 bun 进程可能持有 tmpOutdir 文件句柄导致 rename EPERM（-4048），回退到逐文件复制
    cpSync(tmpOutdir, outdir, { recursive: true })
  }
  // 清理临时目录。rename 成功时 tmpOutdir 已不存在（rmSync 无害）；
  // cpSync 回退后 tmpOutdir 可能残留大量构建产物（曾实测 25MB/23 文件），
  // 且 Windows 句柄占用会吞掉 rmSync（不抛错但仍残留），故重试式清理：
  // 最多 3 轮，期间短暂退避让持有句柄的进程释放；仍失败则告警提示，
  // 由 check-workspace-junk 兜底拦截（dist.tmp 属 junk 目录）。
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      rmSync(tmpOutdir, { recursive: true, force: true })
      if (!existsSync(tmpOutdir)) break
    } catch {
      /* 句柄未释放，等待后重试 */
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  if (existsSync(tmpOutdir)) {
    console.warn(`[build] 提示：${tmpOutdir} 残留未清（Windows 句柄占用），运行 check-workspace-junk 可识别`)
  }
  console.log(`build done: ${outdir} (${targetRuntime})`)
}

function copyOpentuiAssets(outdir) {
  try {
    // 查找 @opentui/core 包路径（bun 安装在 node_modules/.bun/...）
    const opentuiCorePaths = [
      join(process.cwd(), "node_modules", "@opentui", "core"),
      join(process.cwd(), "node_modules", ".bun", "@opentui+core@*", "node_modules", "@opentui", "core"),
    ]
    let srcDir = ""
    for (const p of opentuiCorePaths) {
      // 处理通配符路径
      if (p.includes("*")) {
        const base = join(process.cwd(), "node_modules", ".bun")
        if (existsSync(base)) {
          const entries = readdirSync(base)
          for (const entry of entries) {
            if (entry.startsWith("@opentui+core@")) {
              const candidate = join(base, entry, "node_modules", "@opentui", "core")
              if (existsSync(candidate)) {
                srcDir = candidate
                break
              }
            }
          }
        }
      } else if (existsSync(p)) {
        srcDir = p
        break
      }
    }
    if (!srcDir) {
      console.warn("[build] @opentui/core not found, skipping asset copy")
      return
    }
    // 复制 parser.worker.js
    const workerSrc = join(srcDir, "parser.worker.js")
    const workerDest = join(outdir, "parser.worker.js")
    if (existsSync(workerSrc)) {
      cpSync(workerSrc, workerDest, { force: true })
      console.log(`[build] copied parser.worker.js -> ${outdir}`)
    }
    // 复制 assets 目录（tree-sitter wasm 等）
    const assetsSrc = join(srcDir, "assets")
    const assetsDest = join(outdir, "assets")
    if (existsSync(assetsSrc)) {
      cpSync(assetsSrc, assetsDest, { recursive: true, force: true })
      console.log(`[build] copied assets/ -> ${outdir}`)
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.warn("[build] failed to copy opentui assets:", msg)
  }
}

async function runBuild() {
  if (runtime === "node") {
    // TUI/--mini 也走 Node 目标：OpenTUI 经 koffi 支持 Node，无需 dist-bun（Bun 目标）。
    await buildOnce("node", "./dist")
  } else {
    await buildOnce("bun", "./dist")
  }
}

if (process.env.GYCCODE_BUILD_CHILD === "1") {
  // 子进程：真正执行构建
  await runBuild()
} else {
  // 父进程：Bun 打包器 OOM panic 会直接杀死进程（exit 3/9），脚本内无法
  // catch。用子进程执行构建：正常崩溃（疑似内存不足）时自动以低内存模式
  // （关闭 splitting）重试一次，避免 4GB 机器内存紧张时构建彻底失败。
  const tryBuild = (extraEnv) =>
    spawnSync(process.execPath, ["build.mjs"], {
      stdio: "inherit",
      env: { ...process.env, GYCCODE_BUILD_CHILD: "1", ...extraEnv },
    })
  let result = tryBuild(process.env.GYCCODE_BUILD_LOW_MEM === "1" ? { GYCCODE_BUILD_LOW_MEM: "1" } : {})
  if (result.status !== 0 && process.env.GYCCODE_BUILD_LOW_MEM !== "1") {
    console.log("")
    console.log("[build] 构建失败（疑似内存不足触发 Bun 打包器 OOM panic），自动重试低内存模式（关闭 splitting）...")
    result = tryBuild({ GYCCODE_BUILD_LOW_MEM: "1" })
  }
  if (result.status !== 0) process.exit(result.status ?? 1)
}
