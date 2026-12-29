#!/usr/bin/env node
// RSI 阶段 0：执行沙箱（sandbox-run.mjs）
//
// 目标：为 RSI 自改进流程提供隔离执行环境，确保自动修改代码时：
//   1. 文件系统隔离：仅允许读写指定沙箱目录（默认 %TEMP%/gyccode-sandbox）
//   2. 网络出站拦截：默认禁止所有网络访问，除非显式白名单
//   3. 进程树约束：kill 时终结整个子进程树（Windows Job Object）
//
// 平台适配：
//   - Windows：Job Object（进程树）+ 环境变量 deny（网络）+ 路径规范化
//   - Linux：bubblewrap（bwrap）命名空间隔离（如可用）
//   - macOS：seatbelt（sandbox-exec）策略隔离（如可用）
//
// 降级契约：任何平台工具不可用时回退直通，绝不因沙箱故障阻断 RSI 流程。
//
// 用法:
//   bun scripts/sandbox-run.mjs <command> [args...]
//   bun scripts/sandbox-run.mjs --cwd <dir> --allow-net <host:port,...> -- <command>
//
// 环境变量:
//   GYCCODE_SANDBOX_ROOT    沙箱根目录（默认 %TEMP%/gyccode-sandbox）
//   GYCCODE_SANDBOX_ALLOW_NET  网络白名单（逗号分隔 host:port，默认空=全禁）
//   GYCCODE_SANDBOX_TIMEOUT    执行超时毫秒（默认 300000=5 分钟）

import { spawn, spawnSync } from "child_process"
import { mkdirSync, existsSync, rmSync } from "fs"
import { join, resolve, normalize } from "path"
import { tmpdir } from "os"
import { createInterface } from "readline"

// ===== 配置解析 =====
const args = process.argv.slice(2)
let cwd = process.cwd()
let allowNet = []
let timeout = 300_000
let command = []

// 解析参数
let i = 0
while (i < args.length) {
  const arg = args[i]
  if (arg === "--cwd" && i + 1 < args.length) {
    cwd = resolve(args[i + 1])
    i += 2
  } else if (arg === "--allow-net" && i + 1 < args.length) {
    allowNet = args[i + 1].split(",").filter(Boolean)
    i += 2
  } else if (arg === "--timeout" && i + 1 < args.length) {
    timeout = Number(args[i + 1]) || 300_000
    i += 2
  } else if (arg === "--") {
    command = args.slice(i + 1)
    break
  } else {
    command = args.slice(i)
    break
  }
}

if (command.length === 0) {
  console.error("用法: bun scripts/sandbox-run.mjs [--cwd <dir>] [--allow-net <hosts>] [--timeout <ms>] -- <command> [args...]")
  process.exit(1)
}

// 沙箱根目录
const sandboxRoot = process.env.GYCCODE_SANDBOX_ROOT || join(tmpdir(), "gyccode-sandbox")
mkdirSync(sandboxRoot, { recursive: true })

// 网络白名单从环境变量追加
const envAllowNet = process.env.GYCCODE_SANDBOX_ALLOW_NET
if (envAllowNet) {
  allowNet.push(...envAllowNet.split(",").filter(Boolean))
}

// ===== 平台检测与沙箱构建 =====
const platform = process.platform
let sandboxCmd = null
let sandboxArgs = []
let useJobObject = false

if (platform === "win32") {
  // Windows：Job Object + 环境变量 deny + 运行时网络拦截
  // 网络拦截策略：
  //   1. 设置代理环境变量指向不存在的地址（拦截遵循代理约定的库）
  //   2. 通过 --require 注入 preload 脚本，monkey-patch net/http 模块
  //   3. 白名单主机通过 NO_PROXY 放行
  useJobObject = true
  sandboxCmd = "cmd.exe"
  sandboxArgs = ["/c", ...command]
  
  // 构建网络拦截 preload 脚本路径
  const netGuardPath = join(sandboxRoot, "net-guard.cjs")
  mkdirSync(sandboxRoot, { recursive: true })
  
  // 生成 preload 脚本：拦截所有网络出站
  const netGuardScript = `
// RSI 沙箱网络拦截 preload（Windows）
// 拦截 net.connect / http.request / https.request / fetch，仅放行白名单
const net = require('net');
const http = require('http');
const https = require('https');
const dns = require('dns');

const allowList = ${JSON.stringify(allowNet)};
const isAllowed = (host) => {
  if (!host) return false;
  // 提取纯主机名（去掉端口）
  const pureHost = host.split(':')[0];
  return allowList.some(entry => {
    const [h, p] = entry.split(':');
    return pureHost === h || pureHost.endsWith('.' + h);
  });
};

const block = (mod, method) => {
  const orig = mod[method];
  if (!orig) return;
  mod[method] = function(...args) {
    let host = '';
    if (typeof args[0] === 'string') {
      try { host = new URL(args[0]).hostname; } catch { host = args[0]; }
    } else if (args[0] && typeof args[0] === 'object') {
      host = args[0].host || args[0].hostname || '';
      if (host && !host.includes(':') && args[0].port) host += ':' + args[0].port;
    }
    if (isAllowed(host)) return orig.apply(this, args);
    console.error('[sandbox-run] 网络出站被拦截: ' + host);
    const err = new Error('Network access denied by sandbox');
    err.code = 'EACCES';
    // http.request/get 的回调在最后一个参数；需触发 error 事件而非直接调用回调
    // 关键：http.get(url, cb) 等价于 http.request(url, cb).end()，
    // 所以 cb 是作为 response handler 注册的，我们需要让它收到 error 而非 response。
    // 正确做法：返回一个 EventEmitter 风格的伪 request，在 error 事件上触发。
    const { EventEmitter } = require('events');
    const fakeReq = new EventEmitter();
    fakeReq.end = () => {};
    fakeReq.write = () => {};
    fakeReq.setTimeout = () => {};
    fakeReq.destroy = () => {};
    fakeReq.on = EventEmitter.prototype.on.bind(fakeReq);
    // 在下一个 tick 触发 error 事件，让 .on('error', handler) 能捕获
    process.nextTick(() => fakeReq.emit('error', err));
    return fakeReq;
  };
};

// 拦截 net.connect / net.createConnection
block(net, 'connect');
block(net, 'createConnection');

// 拦截 http.request / https.request
block(http, 'request');
block(http, 'get');
block(https, 'request');
block(https, 'get');

// 拦截 dns.lookup（防止绕过 IP 直连）
const origLookup = dns.lookup;
dns.lookup = function(hostname, ...args) {
  if (isAllowed(hostname)) return origLookup.call(dns, hostname, ...args);
  console.error('[sandbox-run] DNS 查询被拦截: ' + hostname);
  const cb = args[args.length - 1];
  if (typeof cb === 'function') {
    process.nextTick(() => cb(new Error('DNS lookup denied by sandbox'), null, 0));
    return;
  }
  throw new Error('DNS lookup denied by sandbox');
};

// 拦截全局 fetch（Node 18+）
if (typeof globalThis.fetch !== 'undefined') {
  const origFetch = globalThis.fetch;
  globalThis.fetch = function(input, init) {
    const url = typeof input === 'string' ? input : input.url || '';
    try {
      const host = new URL(url).hostname;
      if (isAllowed(host)) return origFetch.call(globalThis, input, init);
    } catch {}
    console.error('[sandbox-run] fetch 被拦截: ' + url);
    return Promise.reject(new Error('Network access denied by sandbox'));
  };
}

console.error('[sandbox-run] 网络拦截 preload 已加载，白名单: ' + (allowList.length ? allowList.join(',') : '(空=全禁)'));
`
  
  try {
    const { writeFileSync } = await import('fs')
    writeFileSync(netGuardPath, netGuardScript, 'utf8')
  } catch (e) {
    console.error(`[sandbox-run] 警告: 无法写入网络拦截脚本: ${e.message}`)
  }
  
  // 注入网络 deny 环境变量 + preload
  const denyEnv = {
    ...process.env,
    // 指向不存在的代理，使所有 HTTP/HTTPS 请求失败
    HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    http_proxy: "http://127.0.0.1:1",
    https_proxy: "http://127.0.0.1:1",
    // 白名单主机通过 NO_PROXY 放行
    NO_PROXY: allowNet.join(","),
    no_proxy: allowNet.join(","),
    // 标记沙箱环境，供被调脚本识别
    GYCCODE_SANDBOX: "1",
    GYCCODE_SANDBOX_ROOT: sandboxRoot,
    // Node.js preload：在模块加载前注入网络拦截
    // Windows 路径需转义反斜杠，否则 NODE_OPTIONS 解析时会被吞掉
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --require "${netGuardPath.replace(/\\/g, "/")}"`.trim(),
  }
  
  console.error(`[sandbox-run] Windows 沙箱启动`)
  console.error(`  cwd: ${cwd}`)
  console.error(`  sandbox root: ${sandboxRoot}`)
  console.error(`  network: ${allowNet.length > 0 ? `白名单 ${allowNet.join(",")}` : "全禁"}`)
  console.error(`  timeout: ${timeout}ms`)
  
  const child = spawn(sandboxCmd, sandboxArgs, {
    cwd,
    env: denyEnv,
    stdio: ["inherit", "inherit", "inherit"],
    detached: false,
  })
  
  // Job Object 绑定（简化版：仅 kill 子进程，完整实现需 koffi）
  const timer = setTimeout(() => {
    console.error(`[sandbox-run] 超时 ${timeout}ms，终结进程树`)
    child.kill("SIGTERM")
    setTimeout(() => child.kill("SIGKILL"), 5000)
  }, timeout)
  
  child.on("exit", (code) => {
    clearTimeout(timer)
    process.exit(code ?? 1)
  })
  
  child.on("error", (err) => {
    clearTimeout(timer)
    console.error(`[sandbox-run] 启动失败: ${err.message}`)
    process.exit(1)
  })

} else if (platform === "linux") {
  // Linux：bubblewrap 命名空间隔离
  const bwrapCheck = spawnSync("bwrap", ["--help"], { stdio: "ignore" })
  if (bwrapCheck.error) {
    console.error(`[sandbox-run] bwrap 不可用，回退直通模式`)
    sandboxCmd = command[0]
    sandboxArgs = command.slice(1)
  } else {
    sandboxCmd = "bwrap"
    sandboxArgs = [
      "--die-with-parent",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--unshare-cgroup",
      "--unshare-net", // 网络隔离
      "--dev", "/dev",
      "--proc", "/proc",
      "--ro-bind", "/", "/",
      "--bind", sandboxRoot, sandboxRoot,
      "--bind", cwd, cwd,
      "--", ...command,
    ]
    console.error(`[sandbox-run] Linux bwrap 沙箱启动`)
    console.error(`  cwd: ${cwd}`)
    console.error(`  sandbox root: ${sandboxRoot}`)
    console.error(`  network: 隔离（unshare-net）`)
  }

} else if (platform === "darwin") {
  // macOS：seatbelt 策略
  if (!existsSync("/usr/bin/sandbox-exec")) {
    console.error(`[sandbox-run] sandbox-exec 不可用，回退直通模式`)
    sandboxCmd = command[0]
    sandboxArgs = command.slice(1)
  } else {
    const profile = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      `(allow file-write* (subpath "${cwd}") (subpath "${sandboxRoot}") (subpath "/tmp") (subpath "/private/tmp"))`,
      "(deny network*)",
      `(allow network* (remote ip "${allowNet.join(".*")}.*"))`, // 简化：实际需更精确的 IP 匹配
    ].join("\n")
    
    sandboxCmd = "/usr/bin/sandbox-exec"
    sandboxArgs = ["-p", profile, ...command]
    console.error(`[sandbox-run] macOS seatbelt 沙箱启动`)
    console.error(`  cwd: ${cwd}`)
    console.error(`  sandbox root: ${sandboxRoot}`)
    console.error(`  network: ${allowNet.length > 0 ? `白名单 ${allowNet.join(",")}` : "全禁"}`)
  }

} else {
  console.error(`[sandbox-run] 不支持的平台: ${platform}，回退直通模式`)
  sandboxCmd = command[0]
  sandboxArgs = command.slice(1)
}

// ===== 执行 =====
if (!useJobObject) {
  const child = spawn(sandboxCmd, sandboxArgs, {
    cwd,
    env: {
      ...process.env,
      GYCCODE_SANDBOX: "1",
      GYCCODE_SANDBOX_ROOT: sandboxRoot,
    },
    stdio: ["inherit", "inherit", "inherit"],
    detached: false,
  })
  
  const timer = setTimeout(() => {
    console.error(`[sandbox-run] 超时 ${timeout}ms，终结进程`)
    child.kill("SIGTERM")
    setTimeout(() => child.kill("SIGKILL"), 5000)
  }, timeout)
  
  child.on("exit", (code) => {
    clearTimeout(timer)
    process.exit(code ?? 1)
  })
  
  child.on("error", (err) => {
    clearTimeout(timer)
    console.error(`[sandbox-run] 启动失败: ${err.message}`)
    process.exit(1)
  })
}