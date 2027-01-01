import { ServerAuth } from "@/server/auth"
import { Effect, Encoding, Layer, Option, Redacted } from "effect"
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiError, HttpApiMiddleware } from "effect/unstable/httpapi"
import { hasPtyConnectTicketURL } from "@/server/shared/pty-ticket"
import { isPublicUIPath } from "@/server/shared/public-ui"
import { isLoopbackAddress } from "@/server/shared/middleware/rate-limit"
export {
  Authorization as ServerAuthorization,
  authorizationLayer as serverAuthorizationLayer,
} from "@/server/shared/middleware/authorization"

const AUTH_TOKEN_QUERY = "auth_token"
const UNAUTHORIZED = 401
const WWW_AUTHENTICATE = 'Basic realm="Secure Area"'

// Avoid HttpApiSecurity alternatives here: Effect security middleware wraps the
// full handler, so a downstream failure can make the next auth alternative run
// and remap an authorized NotFound into Unauthorized.
export class Authorization extends HttpApiMiddleware.Service<Authorization>()(
  "@gyccode/ExperimentalHttpApiAuthorization",
  {
    error: HttpApiError.UnauthorizedNoContent,
  },
) {}

export class PtyConnectAuthorization extends HttpApiMiddleware.Service<PtyConnectAuthorization>()(
  "@gyccode/ExperimentalHttpApiPtyConnectAuthorization",
  {
    error: HttpApiError.UnauthorizedNoContent,
  },
) {}

function emptyCredential() {
  return {
    username: "",
    password: Redacted.make(""),
  }
}

function isLoopbackRequest(request: HttpServerRequest.HttpServerRequest) {
  return Option.match(request.remoteAddress, { onNone: () => false, onSome: isLoopbackAddress })
}

function unauthorizedResponse() {
  return HttpServerResponse.empty({
    status: UNAUTHORIZED,
    headers: { "www-authenticate": WWW_AUTHENTICATE },
  })
}

/**
 * 未配置服务端密码时的兜底：只允许本机 loopback 访问。
 * 审查修复 P1-2：此前 `!required` 直接原样放行，loopback 部署下本机任意
 * 进程（或端口转发场景的远程客户端）可无认证控制服务端（含 bash/PTY）。
 */
function loopbackOnly<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<A, E | HttpApiError.Unauthorized, R | HttpServerRequest.HttpServerRequest> {
  if (isLoopbackRequest(request)) return effect
  return Effect.gen(function* () {
    yield* HttpEffect.appendPreResponseHandler((_request, response) =>
      Effect.succeed(HttpServerResponse.setHeader(response, "www-authenticate", WWW_AUTHENTICATE)),
    )
    return yield* new HttpApiError.Unauthorized({})
  })
}

function validateCredential<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  credential: ServerAuth.DecodedCredentials,
  config: ServerAuth.Info,
) {
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (!ServerAuth.required(config)) return yield* loopbackOnly(effect, request)
    if (!ServerAuth.authorized(credential, config)) {
      yield* HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.setHeader(response, "www-authenticate", WWW_AUTHENTICATE)),
      )
      return yield* new HttpApiError.Unauthorized({})
    }
    return yield* effect
  })
}

function decodeCredential(input: string) {
  return Effect.fromResult(Encoding.decodeBase64String(input)).pipe(
    Effect.match({
      onFailure: emptyCredential,
      onSuccess: (header) => {
        const separator = header.indexOf(":")
        if (separator === -1) return emptyCredential()
        return {
          username: header.slice(0, separator),
          password: Redacted.make(header.slice(separator + 1)),
        }
      },
    }),
  )
}

function credentialFromRequest(request: HttpServerRequest.HttpServerRequest) {
  return credentialFromURL(new URL(request.url, "http://localhost"), request)
}

function credentialFromURL(url: URL, request: HttpServerRequest.HttpServerRequest) {
  // auth_token 查询参数仅限 WebSocket 升级请求：浏览器 WebSocket API 无法
  // 设置 Authorization 头，必须走 URL 传递；普通 HTTP 请求携带 auth_token
  // 会被忽略，防止凭证经访问日志/Referer/浏览器历史泄漏。
  const token = url.searchParams.get(AUTH_TOKEN_QUERY)
  if (token && isWebSocketUpgrade(request)) return decodeCredential(token)
  const match = /^Basic\s+(.+)$/i.exec(request.headers.authorization ?? "")
  const encoded = match?.[1]
  // 凭证缺失一律不放行：无编码段时走既有 fail-closed 分支返回空凭证
  if (encoded) return decodeCredential(encoded)
  return Effect.succeed(emptyCredential())
}

function isWebSocketUpgrade(request: HttpServerRequest.HttpServerRequest) {
  return (
    (request.headers.upgrade ?? "").toLowerCase() === "websocket" &&
    /\bupgrade\b/i.test(request.headers.connection ?? "") &&
    request.method === "GET"
  )
}

function validateRawCredential<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  credential: ServerAuth.DecodedCredentials,
  config: ServerAuth.Info,
  request: HttpServerRequest.HttpServerRequest,
) {
  if (!ServerAuth.required(config)) {
    return isLoopbackRequest(request) ? effect : Effect.succeed(unauthorizedResponse())
  }
  if (!ServerAuth.authorized(credential, config)) return Effect.succeed(unauthorizedResponse())
  return effect
}

export const authorizationRouterMiddleware = HttpRouter.middleware()(
  Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    if (!ServerAuth.required(config))
      return (effect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const url = new URL(request.url, "http://localhost")
          if (isPublicUIPath(request.method, url.pathname)) return yield* effect
          if (!isLoopbackRequest(request)) return unauthorizedResponse()
          return yield* effect
        })

    return (effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        if (isPublicUIPath(request.method, url.pathname)) return yield* effect
        return yield* credentialFromURL(url, request).pipe(
          Effect.flatMap((credential) => validateRawCredential(effect, credential, config, request)),
        )
      })
  }),
)

export const authorizationLayer = Layer.effect(
  Authorization,
  Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    if (!ServerAuth.required(config))
      return Authorization.of((effect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          return yield* loopbackOnly(effect, request)
        }),
      )
    return Authorization.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        return yield* credentialFromRequest(request).pipe(
          Effect.flatMap((credential) => validateCredential(effect, credential, config)),
        )
      }),
    )
  }),
)

export const ptyConnectAuthorizationLayer = Layer.effect(
  PtyConnectAuthorization,
  Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    if (!ServerAuth.required(config))
      return PtyConnectAuthorization.of((effect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const url = new URL(request.url, "http://localhost")
          if (hasPtyConnectTicketURL(url)) return yield* effect
          return yield* loopbackOnly(effect, request)
        }),
      )
    return PtyConnectAuthorization.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        if (hasPtyConnectTicketURL(url)) return yield* effect
        return yield* credentialFromURL(url, request).pipe(
          Effect.flatMap((credential) => validateCredential(effect, credential, config)),
        )
      }),
    )
  }),
)
