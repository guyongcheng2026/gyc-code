// scripts/gen-atlas.mjs - 生成 docs/ATLAS.md 与 docs/HISTORY.md 的 AUTO 数据区
//
// 目的：把「代码全景 + 建设历程」中可自动采集的事实（代码规模 / 命令 / 工具 /
// 测试文件 / 提交历史）从源码与 git 历史直接算出，幂等写入两份文档的
// <!-- AUTO:*:BEGIN/END --> 标记区。语义区（架构地图 / 资料索引 / 阶段叙事 /
// 决策教训）不受影响，由人工维护。
//
// 用法：bun scripts/gen-atlas.mjs   （或 node scripts/gen-atlas.mjs）
// 约定：改完 src/ 后跑一次即可刷新数据区；与「四步收尾铁律」第 3 步配套。
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const REPO = process.cwd()

function git(...args) {
  return execFileSync("git", args, {
    cwd: REPO,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim()
}

// 递归收集目录下匹配扩展名的文件（排除 node_modules / dist / *.gen.ts）
function walk(dir, exts, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === "dist" || e.name === "dist.tmp") continue
      walk(full, exts, out)
    } else if (e.isFile()) {
      if (e.name.endsWith(".gen.ts")) continue
      const ext = path.extname(e.name)
      if (exts.includes(ext)) out.push(full)
    }
  }
  return out
}

function countLines(files) {
  let total = 0
  for (const f of files) {
    try {
      total += fs.readFileSync(f, "utf8").split(/\r?\n/).length
    } catch {
      /* 忽略不可读文件 */
    }
  }
  return total
}

function rel(p) {
  return p.split(path.sep).join("/")
}

// ---- 代码规模（src/ 下 .ts + .tsx，排除 node_modules/dist/gen） ----
function buildStats() {
  const srcDir = path.join(REPO, "src")
  const all = walk(srcDir, [".ts", ".tsx"])
  const totalFiles = all.length
  const totalLines = countLines(all)

  // 按顶层模块统计
  const mods = new Map()
  for (const f of all) {
    const r = rel(path.relative(REPO, f))
    const top = r.split("/")[1] ?? "(root)"
    const cur = mods.get(top) ?? { files: 0, lines: 0 }
    cur.files += 1
    try {
      cur.lines += fs.readFileSync(f, "utf8").split(/\r?\n/).length
    } catch {}
    mods.set(top, cur)
  }

  const lines = []
  lines.push("| 指标 | 数值 |")
  lines.push("|---|---|")
  lines.push(`| 源码文件（.ts + .tsx，排除 node_modules/dist/gen） | ${totalFiles} |`)
  lines.push(`| 源码总行数 | ${totalLines.toLocaleString("en-US")} |`)
  lines.push("")
  lines.push("| 模块 | 文件数 | 行数 |")
  lines.push("|---|---|---|")
  for (const [name, v] of [...mods.entries()].sort((a, b) => b[1].lines - a[1].lines)) {
    lines.push(`| \`src/${name}/\` | ${v.files} | ${v.lines.toLocaleString("en-US")} |`)
  }
  lines.push("")
  lines.push(`> 采集时间：${new Date().toISOString().slice(0, 10)} · 口径见「七、数据口径」。`)
  return lines.join("\n")
}

// ---- 命令全景（解析 command-registry.ts 的 COMMANDS 键） ----
function buildCommands() {
  const regPath = path.join(REPO, "src/gyccode/command-registry.ts")
  const text = fs.readFileSync(regPath, "utf8")
  // 取 COMMANDS 对象块
  const m = text.match(/export const COMMANDS[\s\S]*?\n\}/)
  const keys = []
  if (m) {
    for (const line of m[0].split("\n")) {
      const km = line.match(/^\s{2}([a-zA-Z][\w-]*):\s/)
      if (km) keys.push(km[1])
    }
  }
  const lines = []
  lines.push(`共 **${keys.length}** 个注册键（含别名，如 \`auth\`→providers、\`plug\`→plugin）。`)
  lines.push("")
  lines.push("| 命令 | 命令 | 命令 | 命令 |")
  lines.push("|---|---|---|---|")
  const cols = 4
  for (let i = 0; i < keys.length; i += cols) {
    const row = keys.slice(i, i + cols)
    while (row.length < cols) row.push("")
    lines.push(`| \`${row[0]}\` | \`${row[1]}\` | \`${row[2]}\` | \`${row[3]}\` |`)
  }
  lines.push("")
  lines.push("> 来源：`src/gyccode/command-registry.ts`（生成物，`bun run scripts/generate-command-registry.ts` 重生）。")
  return lines.join("\n")
}

// ---- 工具全景（src/gyccode/tool/ 下非测试文件） ----
function buildTools() {
  const toolDir = path.join(REPO, "src/gyccode/tool")
  const files = walk(toolDir, [".ts", ".tsx"]).filter((f) => !/\.test\.tsx?$/.test(f))
  const names = files.map((f) => path.basename(f, path.extname(f))).sort()
  const lines = []
  lines.push(`共 **${names.length}** 个工具实现文件（src/gyccode/tool/，非测试）。`)
  lines.push("")
  lines.push("| 工具 | 工具 | 工具 | 工具 |")
  lines.push("|---|---|---|---|")
  const cols = 4
  for (let i = 0; i < names.length; i += cols) {
    const row = names.slice(i, i + cols)
    while (row.length < cols) row.push("")
    lines.push(`| \`${row[0]}\` | \`${row[1]}\` | \`${row[2]}\` | \`${row[3]}\` |`)
  }
  lines.push("")
  lines.push("> 工具执行链唯一入口：`src/gyccode/session/tools.ts` 的 `SessionTools.resolve()`。")
  return lines.join("\n")
}

// ---- 测试规模（全仓 *.test.ts(x) 文件数） ----
function buildTests() {
  const srcDir = path.join(REPO, "src")
  const files = walk(srcDir, [".ts", ".tsx"]).filter((f) => /\.test\.tsx?$/.test(f))
  const byMod = new Map()
  for (const f of files) {
    const top = rel(path.relative(REPO, f)).split("/")[1] ?? "(root)"
    byMod.set(top, (byMod.get(top) ?? 0) + 1)
  }
  const lines = []
  lines.push(`测试文件共 **${files.length}** 个（全仓 *.test.ts(x)，含 webapp）。`)
  lines.push("")
  lines.push("| 模块 | 测试文件数 |")
  lines.push("|---|---|")
  for (const [name, n] of [...byMod.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`| \`src/${name}/\` | ${n} |`)
  }
  lines.push("")
  lines.push("> 测试**例数**以 `bun run test` 实测为准（勿裸跑 `bun test`，bunfig exclude 对自动发现不生效会扫入 webapp 产生假失败）。")
  return lines.join("\n")
}

// ---- 历史规模（提交数 / 首末日期 / HEAD） ----
function buildHistoryStats() {
  const total = git("rev-list", "--count", "HEAD")
  // --reverse 后首行即最早提交；-1 须在 --reverse 之后才取得到最旧一条
  const dates = git("log", "--format=%ad", "--date=short", "--reverse").split("\n").filter(Boolean)
  const first = dates[0] ?? "?"
  const last = dates[dates.length - 1] ?? "?"
  const head = git("rev-parse", "--short", "HEAD")
  const lines = []
  lines.push("| 指标 | 数值 |")
  lines.push("|---|---|")
  lines.push(`| 总提交数 | ${total} |`)
  lines.push(`| 首个提交日期 | ${first} |`)
  lines.push(`| 最近提交日期 | ${last} |`)
  lines.push(`| 当前 HEAD | \`${head}\` |`)
  lines.push("")
  lines.push(`> 采集时间：${new Date().toISOString().slice(0, 10)}。`)
  return lines.join("\n")
}

// ---- 里程碑（月度首个 feat 正序 + 最近 15 条） ----
function buildMilestones() {
  const raw = git("log", "--format=%h|%ad|%s", "--date=format:%Y-%m-%d")
  const commits = raw
    .split("\n")
    .map((line) => {
      const [h, d, s] = line.split("|")
      return h && d && s ? { h, d, s } : null
    })
    .filter(Boolean)
  // 各月首个 feat（commits 为最新在前，按月份取首次出现，再正序）
  const byMonth = new Map()
  for (const c of commits) {
    const m = c.d.slice(0, 7)
    if (c.s.startsWith("feat") && !byMonth.has(m)) byMonth.set(m, c)
  }
  const months = [...byMonth.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  const lines = []
  lines.push("### 2.1 月度里程碑（各月首个 feat，正序）")
  lines.push("")
  lines.push("| 月份 | 提交 | 说明 |")
  lines.push("|---|---|---|")
  for (const [m, c] of months) lines.push(`| ${m} | \`${c.h}\` | ${c.s} |`)
  lines.push("")
  lines.push("### 2.2 最近 15 条提交")
  lines.push("")
  lines.push("| 日期 | 提交 | 说明 |")
  lines.push("|---|---|---|")
  for (const c of commits.slice(0, 15)) lines.push(`| ${c.d} | \`${c.h}\` | ${c.s} |`)
  lines.push("")
  lines.push("> 完整历史：`git log --oneline`。阶段叙事见「三、阶段叙事」。")
  return lines.join("\n")
}

// ---- 替换 AUTO 标记区 ----
function replaceBlock(file, marker, content) {
  let text = fs.readFileSync(file, "utf8")
  const begin = `<!-- AUTO:${marker}:BEGIN -->`
  const end = `<!-- AUTO:${marker}:END -->`
  const bi = text.indexOf(begin)
  const ei = text.indexOf(end)
  if (bi === -1 || ei === -1 || ei < bi) {
    console.warn(`[gen-atlas] 未找到标记 ${marker}（${file}），跳过`)
    return false
  }
  text = text.slice(0, bi + begin.length) + "\n" + content + "\n" + text.slice(ei)
  fs.writeFileSync(file, text, "utf8")
  console.log(`[gen-atlas] 已刷新 ${path.basename(file)} :: ${marker}`)
  return true
}

function main() {
  const atlas = path.join(REPO, "docs/ATLAS.md")
  const history = path.join(REPO, "docs/HISTORY.md")
  if (!fs.existsSync(atlas) || !fs.existsSync(history)) {
    console.error("[gen-atlas] 缺少 docs/ATLAS.md 或 docs/HISTORY.md")
    process.exit(1)
  }
  replaceBlock(atlas, "STATS", buildStats())
  replaceBlock(atlas, "COMMANDS", buildCommands())
  replaceBlock(atlas, "TOOLS", buildTools())
  replaceBlock(atlas, "TESTS", buildTests())
  replaceBlock(history, "HISTORY_STATS", buildHistoryStats())
  replaceBlock(history, "MILESTONES", buildMilestones())
  console.log("[gen-atlas] 完成")
}

main()
