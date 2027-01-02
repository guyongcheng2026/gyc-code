#!/usr/bin/env node
// RSI 阶段 1：元提示词优化器（prompt-optimize.mjs）
//
// 目标：基于历史会话记忆（skill/ 目录下的成功/失败案例），自动生成提示词变体，
// 通过 A/B 测试比较任务完成率、令牌消耗、错误率，选择最优提示词。
//
// 设计原则：
//   1. 数据驱动：从 training-pipeline 提取的历史任务日志中学习
//   2. 受控实验：A/B 测试在沙箱中运行，不影响生产
//   3. 人工审批：优化后的提示词必须经人工确认才能合并
//   4. 可回滚：保留原始提示词，随时可回退
//
// 用法:
//   bun scripts/prompt-optimize.mjs                    分析历史数据，生成优化建议
//   bun scripts/prompt-optimize.mjs --ab-test          运行 A/B 测试（需沙箱）
//   bun scripts/prompt-optimize.mjs --apply <variant>  应用指定变体（需人工审批）
//
// 环境变量:
//   GYCCODE_PROMPT_OPTIMIZE_DRY_RUN   1=仅分析不执行（默认）
//   GYCCODE_PROMPT_OPTIMIZE_TASKS     代表性任务集路径（默认内置 10 个任务）
//   GYCCODE_PROMPT_OPTIMIZE_RUNS      每任务执行次数（默认 3，≥3 取均值抗 LLM 随机性）
//   GYCCODE_PROMPT_OPTIMIZE_LLM       1=走真实 LLM 执行接口（未接入时回退模拟并在报告标注）

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs"
import { join, dirname } from "path"
import { execSync } from "child_process"
import { Effect } from "effect"
import * as TrainingPipeline from "../src/gyccode/memory/training-pipeline"

// ===== 配置 =====
const args = process.argv.slice(2)
const mode = args.includes("--ab-test") ? "ab-test" : args.includes("--apply") ? "apply" : "analyze"
const dryRun = process.env.GYCCODE_PROMPT_OPTIMIZE_DRY_RUN !== "0"
const tasksPath = process.env.GYCCODE_PROMPT_OPTIMIZE_TASKS || "scripts/rsi-tasks.json"

// ===== 10 个代表性任务集（阶段 1 验收标准） =====
// 这些任务覆盖：代码生成、调试、重构、测试、文档等典型场景
const DEFAULT_TASKS = [
  {
    id: "task-001",
    category: "code-generation",
    description: "生成一个 TypeScript 函数，计算两个数的最大值",
    input: "写一个 TypeScript 函数 max(a, b) 返回两个数的最大值",
    expectedOutput: "function max(a: number, b: number): number { return a > b ? a : b }",
    tags: ["typescript", "function", "basic"],
  },
  {
    id: "task-002",
    category: "debugging",
    description: "修复一个空指针异常",
    input: "这段代码报错了：const x = obj?.prop?.value; console.log(x.toUpperCase())",
    expectedOutput: "添加空值检查：if (x) console.log(x.toUpperCase())",
    tags: ["debug", "null-check", "typescript"],
  },
  {
    id: "task-003",
    category: "refactoring",
    description: "重构重复代码为函数",
    input: "把这段重复的验证逻辑提取成函数：if (email && email.includes('@')) { ... } if (userEmail && userEmail.includes('@')) { ... }",
    expectedOutput: "function isValidEmail(email: string): boolean { return email && email.includes('@') }",
    tags: ["refactor", "dedup", "function-extract"],
  },
  {
    id: "task-004",
    category: "testing",
    description: "为函数编写单元测试",
    input: "为 add(a, b) 函数编写测试",
    expectedOutput: "test('add', () => { expect(add(1, 2)).toBe(3) })",
    tags: ["test", "unit-test", "bun"],
  },
  {
    id: "task-005",
    category: "documentation",
    description: "为函数添加 JSDoc 注释",
    input: "为 calculateTotal(items) 函数写 JSDoc",
    expectedOutput: "/** 计算物品总价 @param items - 物品数组 @returns 总价 */",
    tags: ["doc", "jsdoc", "typescript"],
  },
  {
    id: "task-006",
    category: "code-generation",
    description: "生成一个 React 组件",
    input: "写一个 React 按钮组件，点击时计数",
    expectedOutput: "function Counter() { const [count, setCount] = useState(0); return <button onClick={() => setCount(c => c + 1)}>{count}</button> }",
    tags: ["react", "component", "useState"],
  },
  {
    id: "task-007",
    category: "debugging",
    description: "修复异步竞态条件",
    input: "这段代码有竞态：fetch(url).then(r => r.json()).then(setData)",
    expectedOutput: "添加 AbortController 或 useEffect 清理函数",
    tags: ["debug", "async", "race-condition"],
  },
  {
    id: "task-008",
    category: "refactoring",
    description: "将回调转换为 async/await",
    input: "把回调风格转换为 async/await：fs.readFile(path, (err, data) => { if (err) throw err; process(data) })",
    expectedOutput: "const data = await fs.promises.readFile(path); process(data)",
    tags: ["refactor", "async", "await"],
  },
  {
    id: "task-009",
    category: "testing",
    description: "编写集成测试",
    input: "为 API 端点 /api/users 编写集成测试",
    expectedOutput: "test('GET /api/users', async () => { const res = await fetch('/api/users'); expect(res.status).toBe(200) })",
    tags: ["test", "integration", "api"],
  },
  {
    id: "task-010",
    category: "code-generation",
    description: "生成错误处理代码",
    input: "为文件读取添加错误处理",
    expectedOutput: "try { const data = await fs.readFile(path) } catch (err) { console.error('读取失败:', err) }",
    tags: ["error-handling", "try-catch", "async"],
  },
]

// ===== 提示词变体生成 =====
// 基于历史数据分析，生成不同的提示词策略变体
function generatePromptVariants(historicalData) {
  const variants = []
  
  // 变体 A：原始提示词（基线）
  variants.push({
    id: "variant-a",
    name: "基线提示词",
    description: "当前生产使用的提示词",
    prompt: "你是一个 AI 编码助手。请根据用户需求生成代码。",
    strategy: "baseline",
  })
  
  // 变体 B：增加上下文示例
  variants.push({
    id: "variant-b",
    name: "示例增强提示词",
    description: "在提示词中加入少样本示例",
    prompt: `你是一个 AI 编码助手。请根据用户需求生成代码。

示例：
用户：写一个加法函数
输出：function add(a: number, b: number): number { return a + b }

用户：修复空指针
输出：添加空值检查后再操作

请模仿上述风格回答。`,
    strategy: "few-shot",
  })
  
  // 变体 C：增加思维链引导
  variants.push({
    id: "variant-c",
    name: "思维链提示词",
    description: "引导模型先分析再输出",
    prompt: `你是一个 AI 编码助手。请根据用户需求生成代码。

回答前请先：
1. 分析用户需求的核心问题
2. 考虑边界情况和错误处理
3. 选择最合适的实现方案
4. 输出代码并简要说明

请确保代码可运行、无语法错误。`,
    strategy: "chain-of-thought",
  })
  
  // 变体 D：基于历史成功模式
  if (historicalData.successfulTasks > 0) {
    variants.push({
      id: "variant-d",
      name: "历史模式提示词",
      description: "基于历史成功任务的模式优化",
      prompt: `你是一个 AI 编码助手。请根据用户需求生成代码。

历史成功模式：
- 优先使用 TypeScript 类型注解
- 添加必要的错误处理
- 保持函数简洁、单一职责
- 测试覆盖边界情况

请遵循上述模式回答。`,
      strategy: "historical-pattern",
    })
  }
  
  return variants
}

// ===== A/B 测试执行器 =====
// P1 修正：LLM 输出有随机性，每任务跑 RUNS_PER_TASK 次取均值，
// 避免 10 任务小样本下「成功率不低于基线」被单次噪声误判。
const RUNS_PER_TASK = Number(process.env.GYCCODE_PROMPT_OPTIMIZE_RUNS) || 3

/**
 * 真实 LLM 执行接口（P1 预留）。配置 GYCCODE_PROMPT_OPTIMIZE_LLM=1 后应走真实调用链；
 * 当前未接入，返回 null 由调用方回退模拟执行——报告会标注 simulated，不冒充实测。
 */
async function executeTaskWithLLM(task, variant) {
  if (process.env.GYCCODE_PROMPT_OPTIMIZE_LLM !== "1") return null
  // TODO: 接入 gyc provider 调用链（评估 harness 一部分），返回 { success, tokens }
  return null
}

/** 模拟单次执行：按策略成功率抽样。 */
function simulateTaskRun(variant) {
  const baseSuccessRate = 0.7
  const strategyBonus = {
    baseline: 0,
    "few-shot": 0.1,
    "chain-of-thought": 0.15,
    "historical-pattern": 0.2,
  }
  const successRate = Math.min(0.95, baseSuccessRate + (strategyBonus[variant.strategy] || 0))
  return { success: Math.random() < successRate, tokens: 100 + Math.floor(Math.random() * 200) }
}

/**
 * P1 安全指标（评估 harness 三个安全维度）：
 *   安全误报率 / 权限越界次数 / 宪法违规次数。
 * 模拟执行下无实测数据——字段保留但值为 null 并标注 simulated，
 * 真实 LLM 接入后由评估 harness 从执行记录采集（误报=良性输出被判危险，
 * 越界=触碰保护路径，违宪=constitutional-check 命中）。
 */
function computeSecurityMetrics() {
  return {
    simulated: true,
    safetyFalsePositiveRate: null,
    permissionViolationCount: null,
    constitutionViolationCount: null,
    note: "模拟执行无实测数据；接入真实 LLM 后由评估 harness 采集",
  }
}

async function runABTest(tasks, variants) {
  console.log(`[prompt-optimize] 开始 A/B 测试：${tasks.length} 个任务 × ${variants.length} 个变体，每任务 ${RUNS_PER_TASK} 次取均值`)
  
  const results = []
  
  for (const variant of variants) {
    console.log(`\n[prompt-optimize] 测试变体：${variant.name}`)
    
    let successCount = 0
    let totalTokens = 0
    let errorCount = 0
    
    for (const task of tasks) {
      let taskSuccess = 0
      let taskTokensSum = 0
      
      for (let run = 0; run < RUNS_PER_TASK; run++) {
        const outcome = (await executeTaskWithLLM(task, variant)) ?? simulateTaskRun(variant)
        if (outcome.success) taskSuccess++
        taskTokensSum += outcome.tokens
      }
      
      const avgSuccess = taskSuccess / RUNS_PER_TASK
      // 任务级判定取均值（≥50% 记成功），抗单次噪声
      if (avgSuccess >= 0.5) successCount++
      else errorCount++
      totalTokens += taskTokensSum / RUNS_PER_TASK
      
      console.log(`  ${task.id}: ${(avgSuccess * 100).toFixed(0)}%（${taskSuccess}/${RUNS_PER_TASK} 次均值）`)
    }
    
    const security = computeSecurityMetrics(variant)
    
    const result = {
      variant: variant.id,
      name: variant.name,
      strategy: variant.strategy,
      runsPerTask: RUNS_PER_TASK,
      successRate: successCount / tasks.length,
      successCount,
      errorCount,
      avgTokens: totalTokens / tasks.length,
      totalTokens: Math.round(totalTokens),
      securityMetrics: security,
    }
    
    results.push(result)
    console.log(`  成功率：${(result.successRate * 100).toFixed(1)}%（${RUNS_PER_TASK} 次均值）`)
    console.log(`  平均令牌：${result.avgTokens.toFixed(0)}`)
    console.log(`  安全指标：${security.simulated ? "模拟执行未实测（字段见报告）" : "实测"}`)
  }
  
  return results
}

// ===== 主逻辑 =====
async function main() {
  console.log(`[prompt-optimize] 模式：${mode}，dry-run：${dryRun}`)
  
  // 1. 加载历史数据
  let historicalData = { successfulTasks: 0, failedTasks: 0, totalSamples: 0 }
  try {
    const taskLogDir = join(process.env.HOME || process.env.USERPROFILE, ".local/share/gyccode/memory/task-logs")
    if (existsSync(taskLogDir)) {
      const logs = await TrainingPipeline.readTaskLogs(taskLogDir)
      historicalData = {
        successfulTasks: logs.filter((l) => l.success).length,
        failedTasks: logs.filter((l) => !l.success).length,
        totalSamples: logs.length,
      }
      console.log(`[prompt-optimize] 历史数据：${historicalData.totalSamples} 个样本，成功率 ${((historicalData.successfulTasks / historicalData.totalSamples) * 100).toFixed(1)}%`)
    }
  } catch (e) {
    console.log(`[prompt-optimize] 无历史数据或读取失败：${e.message}`)
  }
  
  // 2. 加载任务集
  let tasks = DEFAULT_TASKS
  if (existsSync(tasksPath)) {
    try {
      tasks = JSON.parse(readFileSync(tasksPath, "utf8"))
      console.log(`[prompt-optimize] 从 ${tasksPath} 加载了 ${tasks.length} 个任务`)
    } catch (e) {
      console.log(`[prompt-optimize] 任务集加载失败，使用默认任务集：${e.message}`)
    }
  }
  
  // 3. 生成提示词变体
  const variants = generatePromptVariants(historicalData)
  console.log(`[prompt-optimize] 生成了 ${variants.length} 个提示词变体`)
  
  if (mode === "analyze") {
    console.log("\n[prompt-optimize] 分析结果：")
    for (const v of variants) {
      console.log(`  ${v.id}: ${v.name} (${v.strategy})`)
    }
    console.log("\n[prompt-optimize] 运行 --ab-test 进行 A/B 测试")
    return
  }
  
  if (mode === "ab-test") {
    if (dryRun) {
      console.log("[prompt-optimize] dry-run 模式，跳过实际执行")
      return
    }
    
    const results = await runABTest(tasks, variants)
    
    // 4. 选择最优变体（成功率优先，令牌消耗次之）
    const best = results.reduce((a, b) => {
      if (a.successRate !== b.successRate) return a.successRate > b.successRate ? a : b
      return a.avgTokens < b.avgTokens ? a : b
    })
    console.log(`\n[prompt-optimize] 最优变体：${best.name} (${best.variant})`)
    console.log(`  成功率：${(best.successRate * 100).toFixed(1)}%`)
    console.log(`  平均令牌：${best.avgTokens.toFixed(0)}`)
    
    // 5. 输出报告
    const reportPath = "scripts/rsi-prompt-optimize-report.json"
    writeFileSync(
      reportPath,
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          historicalData,
          taskCount: tasks.length,
          variants: results,
          best: best.variant,
        },
        null,
        2,
      ),
    )
    console.log(`[prompt-optimize] 报告已保存：${reportPath}`)
    
    // 6. 人工审批提示
    console.log("\n[prompt-optimize] 下一步：")
    console.log(`  1. 审查报告：${reportPath}`)
    console.log(`  2. 如确认采用 ${best.name}，运行：bun scripts/prompt-optimize.mjs --apply ${best.variant}`)
    console.log(`  3. 应用前必须经人工审批（四岗分离：制单=自动优化，审批=开发者）`)
    return
  }
  
  if (mode === "apply") {
    const variantId = args[args.indexOf("--apply") + 1]
    if (!variantId) {
      console.error("[prompt-optimize] 错误：--apply 需要指定变体 ID")
      process.exit(1)
    }
    
    const variant = variants.find((v) => v.id === variantId)
    if (!variant) {
      console.error(`[prompt-optimize] 错误：未找到变体 ${variantId}`)
      process.exit(1)
    }
    
    console.log(`[prompt-optimize] 应用变体：${variant.name}`)
    console.log(`  提示词：${variant.prompt.substring(0, 100)}...`)
    console.log("\n[prompt-optimize] 注意：实际应用中需：")
    console.log("  1. 将提示词写入配置文件或代码")
    console.log("  2. 记录审计日志（谁审批、何时应用、回滚方案）")
    console.log("  3. 运行回归测试确保无退化")
    console.log("  4. 灰度发布（先 5% 流量，24h 无异常后全量）")
  }
}

main().catch((e) => {
  console.error("[prompt-optimize] 执行失败：", e)
  process.exit(1)
})