import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

const REPO = "C:/gyc-code"
const OUT_DIR = join(REPO, "security")
const OUT_PATH = join(OUT_DIR, "edr-monitor-result.json")

// 可疑进程关键字
const SUSPICIOUS_PROCESSES = ["mimikatz", "procdump", "lsass", "nc.exe", "powershell -enc", "curl -X POST"]
// 可疑网络连接
const SUSPICIOUS_CONNECTIONS = ["4444", "1337", "31337", "12345"]

// 模拟从系统日志读取事件
function readSystemEvents() {
  // 模拟数据
  return [
    { timestamp: new Date().toISOString(), type: "process", name: "powershell -enc", user: "admin", detail: "Encoded PowerShell command" },
    { timestamp: new Date().toISOString(), type: "network", name: "outbound", port: "4444", user: "admin", detail: "Reverse shell connection" },
    { timestamp: new Date().toISOString(), type: "file", name: "C:\\Users\\admin\\Documents\\secret.docx", user: "admin", detail: "File encrypted" },
    { timestamp: new Date().toISOString(), type: "process", name: "notepad.exe", user: "admin", detail: "Normal process" }
  ]
}

function detectThreat(event) {
  if (event.type === "process") {
    for (const p of SUSPICIOUS_PROCESSES) {
      if (event.name.toLowerCase().includes(p.toLowerCase())) {
        return { type: "恶意进程", detail: p }
      }
    }
  }
  if (event.type === "network") {
    for (const port of SUSPICIOUS_CONNECTIONS) {
      if (event.port === port) {
        return { type: "可疑网络连接", detail: "端口 " + port }
      }
    }
  }
  if (event.type === "file" && event.detail.includes("encrypted")) {
    return { type: "勒索软件加密", detail: event.name }
  }
  return null
}

function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  const events = readSystemEvents()
  const threats = []

  for (const event of events) {
    const threat = detectThreat(event)
    if (threat) {
      threats.push({
        timestamp: event.timestamp,
        type: threat.type,
        detail: threat.detail,
        sourceEvent: event
      })
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    totalEvents: events.length,
    threatCount: threats.length,
    threats: threats
  }

  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2))
  console.log("[ok] edr-log-monitor: 监控事件 " + events.length + " 个，威胁 " + threats.length + " 个，输出：" + OUT_PATH)
  for (const t of threats) {
    console.log("  - " + t.timestamp + " " + t.type + ": " + t.detail)
  }
}

try {
  main()
} catch (err) {
  console.error("[fail]", err.message)
  process.exit(1)
}
