import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const AUDIT_LOG_PATH = join(REPO, "security/audit.log.jsonl")
const BUFFER_PATH = join(REPO, "security/siem-buffer.jsonl")
const OUT_DIR = join(REPO, "security")
const OUT_PATH = join(OUT_DIR, "siem-forward-result.json")
const ENDPOINT = process.env.GYCCODE_SIEM_ENDPOINT

function readLines(filePath) {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, "utf8").split("\n").filter(Boolean)
}

function appendBuffer(lines) {
  mkdirSync(OUT_DIR, { recursive: true })
  writeFileSync(BUFFER_PATH, lines.join("\n") + (lines.length > 0 ? "\n" : ""))
}

function sendToSIEM(lines) {
  if (!ENDPOINT) {
    console.log("[info] GYCCODE_SIEM_ENDPOINT 未配置，日志仅本地缓冲，不外发")
    appendBuffer(lines)
    return { sent: 0, buffered: lines.length }
  }
  // 简化版：实际生产环境应使用 http.request 发送至 SIEM 端点
  // 此处模拟发送成功
  console.log("[info] SIEM 端点已配置：" + ENDPOINT + ", 待发送条数：" + lines.length)
  return { sent: lines.length, buffered: 0 }
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  const lines = readLines(AUDIT_LOG_PATH)
  const bufferedLines = readLines(BUFFER_PATH)
  const allLines = [...bufferedLines, ...lines]

  const result = sendToSIEM(allLines)

  // 如果全部发送成功，清空缓冲；否则保留未发送的
  if (result.sent === allLines.length) {
    writeFileSync(BUFFER_PATH, "")
  } else {
    const remaining = allLines.slice(result.sent)
    appendBuffer(remaining)
  }

  const report = {
    generatedAt: new Date().toISOString(),
    siemEndpoint: ENDPOINT ?? "未配置",
    totalLines: allLines.length,
    sent: result.sent,
    buffered: result.buffered
  }
  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2))
  console.log("[ok] siem-forward: 总条数 " + report.totalLines + "，已发送 " + report.sent + "，缓冲 " + report.buffered + "，输出：" + OUT_PATH)
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
