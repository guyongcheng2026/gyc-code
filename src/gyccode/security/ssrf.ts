import { Effect } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { isIPv4 } from "net"
import { lookup } from "dns/promises"

/** 去掉 IPv6 字面量方括号与末尾根域名点，统一小写。 */
export function normalizeHostname(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase().replace(/\.$/, "")
  return trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed
}

// 判断主机名是否为私网/回环/链路本地地址（SSRF 防护，fail-closed）
export function isPrivateHost(hostname: string): boolean {
  const bare = normalizeHostname(hostname)
  const h = bare.toLowerCase()

  // 回环地址
  if (h === "localhost" || h === "::1" || h === "0.0.0.0" || h === "0") return true

  // IPv4-mapped IPv6（::ffff:a.b.c.d）：提取内嵌 IPv4 后按 IPv4 规则校验，
  // 防止用映射地址形式绕过私网拦截（如 ::ffff:10.1.2.3 实际连接 10.1.2.3）
  const mapped = h.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/)
  const mappedIP = mapped?.[1]
  if (mappedIP) return isPrivateIPv4(mappedIP)

  // IPv4 私网/回环/链路本地
  if (isIPv4(bare)) return isPrivateIPv4(bare)

  // IPv6 私网/链路本地/未指定地址
  if (h.includes(":")) {
    if (h.startsWith("fc") || h.startsWith("fd")) return true // 私网 fc00::/7
    if (h.startsWith("fe80")) return true // 链路本地 fe80::/10
    if (h === "::" || h === "0:0:0:0:0:0:0:0") return true // 未指定地址
    // IPv4-mapped/compatible 的十六进制写法（::ffff:7f00:1 之类）无法可靠反解，
    // 一律视为不安全（fail-closed）
    if (h.startsWith("::ffff:") || h.startsWith("::")) return true
  }

  // 云元数据端点常见主机名
  const blocklist = ["169.254.169.254", "metadata.google.internal", "instance-data/latest"]
  if (blocklist.includes(bare)) return true
  return false
}

// 判断 IPv4 地址是否属于私网/回环/链路本地/保留段（SSRF 防护，fail-closed）
export function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number)
  // 非法地址（非数字/越界）一律视为不安全，fail-closed
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return true
  // 长度已校验为 4 段；索引访问在 noUncheckedIndexedAccess 下仍为 number|undefined，
  // 前三段缺失时同样按不安全处理（fail-closed，与上方非法地址分支一致）
  if (parts[0] === undefined || parts[1] === undefined || parts[2] === undefined) return true
  if (parts[0] === 127) return true // 回环 127.0.0.0/8
  if (parts[0] === 10) return true // 私网 10.0.0.0/8
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true // 私网 172.16.0.0/12
  if (parts[0] === 192 && parts[1] === 168) return true // 私网 192.168.0.0/16
  if (parts[0] === 169 && parts[1] === 254) return true // 链路本地 169.254.0.0/16
  if (parts[0] === 0) return true // 当前网络 0.0.0.0/8
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true // CGNAT 100.64.0.0/10（含阿里云元数据 100.100.100.200）
  if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true // 基准测试 198.18.0.0/15
  if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true // IETF 保留 192.0.0.0/24
  if (parts[0] === 192 && parts[1] === 0 && parts[2] === 2) return true // TEST-NET-1
  if (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) return true // TEST-NET-2
  if (parts[0] === 203 && parts[1] === 0 && parts[2] === 113) return true // TEST-NET-3
  if (parts[0] >= 240) return true // 保留 240.0.0.0/4（含 255.255.255.255）
  return false
}

/** 校验 URL 协议为 http/https 且主机非私网/回环地址；返回解析后的 URL。 */
export function assertPublicHttpUrl(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error("非法 URL：" + rawUrl)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("URL 仅允许 http/https 协议：" + url.protocol)
  }
  if (isPrivateHost(url.hostname)) {
    throw new Error("URL 禁止指向私网/回环地址：" + url.hostname)
  }
  return url
}

/** DNS 解析并确认所有地址均为公网（防 DNS rebinding；解析失败 fail-closed）。 */
export function assertPublicResolution(hostname: string): Effect.Effect<void, Error> {
  const bare = normalizeHostname(hostname)
  return Effect.tryPromise(() => lookup(bare, { all: true })).pipe(
    Effect.catch(() => Effect.fail(new Error(`Unable to resolve ${bare} for SSRF safety check`))),
    Effect.flatMap((entries) =>
      entries.some((entry) => isPrivateHost(entry.address))
        ? Effect.fail(new Error("URL resolves to a private/loopback address: " + bare))
        : Effect.void,
    ),
  )
}

/**
 * Follows HTTP redirects manually, re-validating the SSRF blocklist on every
 * hop. Native redirect following is disabled via `redirect: "manual"`, because
 * the initial-URL-only check would otherwise be bypassed by a 3xx response
 * pointing at a private/loopback/metadata address.
 */
export function redirectLoop(
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  remaining: number,
): Effect.Effect<HttpClientResponse.HttpClientResponse, Error> {
  return Effect.gen(function* () {
    const response = yield* client.execute(request)
    const status = response.status
    if (remaining <= 0 || status < 300 || status >= 400) return response
    const location = response.headers["location"]
    if (!location) return response
    const next = new URL(location, response.request.url)
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      throw new Error(`Redirect target uses disallowed protocol: ${next.protocol}`)
    }
    if (isPrivateHost(next.hostname)) {
      throw new Error(`Redirect target points to a private/loopback address: ${next.hostname}`)
    }
    yield* assertPublicResolution(next.hostname)
    return yield* redirectLoop(client, HttpClientRequest.setUrl(request, next), remaining - 1)
  })
}
