import { ServerAuth } from "../auth"
import { UnauthorizedError } from "@gyccode/protocol/errors"
import { Authorization } from "@gyccode/protocol/middleware/authorization"
export { Authorization } from "@gyccode/protocol/middleware/authorization"
import { hasPtyConnectTicketURL } from "@gyccode/protocol/groups/pty"
import { Effect, Encoding, Layer, Option, Redacted } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { isLoopbackAddress } from "./rate-limit"

const AUTH_TOKEN_QUERY = "auth_token"
const WWW_AUTHENTICATE = 'Basic realm="Secure Area"'

function emptyCredential() {
  return { username: "", password: Redacted.make("") }
}

function decodeCredential(input: string) {
  return Effect.fromResult(Encoding.decodeBase64String(input)).pipe(
    Effect.match({
      onFailure: emptyCredential,
      onSuccess: (header) => {
        const separator = header.indexOf(":")
        if (separator === -1) return emptyCredential()
        return { username: header.slice(0, separator), password: Redacted.make(header.slice(separator + 1)) }
      },
    }),
  )
}

function credentialFromRequest(request: HttpServerRequest.HttpServerRequest) {
  const url = new URL(request.url, "http://localhost")
  // query 凭据仅限 WebSocket 升级请求（浏览器无法在 upgrade 上自定义头）；
  // 普通请求一律走 Authorization 头，避免凭据泄漏到访问日志/代理/浏览器历史
  const isUpgrade = (request.headers.upgrade ?? "").toLowerCase() === "websocket"
  const token = isUpgrade ? url.searchParams.get(AUTH_TOKEN_QUERY) : null
  if (token) return decodeCredential(token)
  const match = /^Basic\s+(.+)$/i.exec(request.headers.authorization ?? "")
  if (match) {
    // 捕获组缺失时按无凭据处理，保持 fail-closed
    const basic = match[1]
    if (basic) return decodeCredential(basic)
  }
  return Effect.succeed(emptyCredential())
}

export const authorizationLayer = Layer.effect(
  Authorization,
  Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    // 审查修复 P1-2：未配置服务端密码时不再无条件放行，只允许本机 loopback 访问，
    // 防止端口转发或本机任意进程无认证控制服务端（含 bash/PTY）。
    if (!ServerAuth.required(config))
      return Authorization.of((effect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const loopback = Option.match(request.remoteAddress, { onNone: () => false, onSome: isLoopbackAddress })
          if (loopback) return yield* effect
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(HttpServerResponse.setHeader(response, "www-authenticate", WWW_AUTHENTICATE)),
          )
          return yield* new UnauthorizedError({ message: "Authentication required" })
        }),
      )
    return Authorization.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        // Browsers cannot set headers on WebSocket upgrades, so a ticketed PTY connect skips
        // credential checks here; the connect handler consumes and validates the ticket.
        if (hasPtyConnectTicketURL(new URL(request.url, "http://localhost"))) return yield* effect
        const credential = yield* credentialFromRequest(request)
        if (ServerAuth.authorized(credential, config)) return yield* effect
        yield* HttpEffect.appendPreResponseHandler((_request, response) =>
          Effect.succeed(HttpServerResponse.setHeader(response, "www-authenticate", WWW_AUTHENTICATE)),
        )
        return yield* new UnauthorizedError({ message: "Authentication required" })
      }),
    )
  }),
)
