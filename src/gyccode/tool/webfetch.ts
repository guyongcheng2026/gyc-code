import { Effect, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient"
import { Parser } from "htmlparser2"
import * as Tool from "./tool"
import TurndownService from "turndown"
import DESCRIPTION from "./webfetch.txt"
import { isImageAttachment } from "@/util/media"
import { summarizeText, type Summarizer } from "./summarize"
import { assertPublicHttpUrl, assertPublicResolution, redirectLoop } from "../security/ssrf"

export { redirectLoop } from "../security/ssrf"

const MAX_RESPONSE_SIZE = 5 * 1024 * 1024 // 5MB
const DEFAULT_TIMEOUT = 30 * 1000 // 30 seconds
const MAX_REDIRECTS = 5
const MAX_TIMEOUT = 120 * 1000 // 2 minutes

export const Parameters = Schema.Struct({
  url: Schema.String.annotate({ description: "The URL to fetch content from" }),
  format: Schema.Literals(["text", "markdown", "html"])
    .annotate({
      description: "The format to return the content in (text, markdown, or html). Defaults to markdown.",
      default: "markdown",
    })
    .pipe(Schema.withDecodingDefault(Effect.succeed("markdown" as const))),
  timeout: Schema.optional(Schema.Number).annotate({ description: "Optional timeout in seconds (max 120)" }),
})

export const WebFetchTool = Tool.define(
  "webfetch",
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          if (!params.url.startsWith("http://") && !params.url.startsWith("https://")) {
            throw new Error("URL must start with http:// or https://")
          }

          // SSRF 防护：拒绝私网/回环/链路本地地址；DNS 解析后二次校验防 rebinding
          const parsedUrl = assertPublicHttpUrl(params.url)
          yield* assertPublicResolution(parsedUrl.hostname)

          // 7.3-P0：出口地址白名单。配置 GYCCODE_WEBFETCH_ALLOW_HOSTS 后，仅允许访问白名单内主机，
          // 未知外联地址默认拒绝，防止模型被诱导将数据外传至未知域名。
          const allowHostsEnv = process.env.GYCCODE_WEBFETCH_ALLOW_HOSTS
          if (allowHostsEnv && allowHostsEnv.trim().length > 0) {
            const allowHosts = new Set(
              allowHostsEnv.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
            )
            if (!allowHosts.has(parsedUrl.hostname.toLowerCase())) {
              throw new Error(
                `URL host not in allowlist: ${parsedUrl.hostname}. Set GYCCODE_WEBFETCH_ALLOW_HOSTS to permit.`,
              )
            }
          }

          yield* ctx.ask({
            permission: "webfetch",
            patterns: [params.url],
            always: ["*"],
            metadata: {
              url: params.url,
              format: params.format,
              timeout: params.timeout,
            },
          })

          const timeout = Math.min((params.timeout ?? DEFAULT_TIMEOUT / 1000) * 1000, MAX_TIMEOUT)

          // Build Accept header based on requested format with q parameters for fallbacks
          let acceptHeader = "*/*"
          switch (params.format) {
            case "markdown":
              acceptHeader = "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1"
              break
            case "text":
              acceptHeader = "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1"
              break
            case "html":
              acceptHeader =
                "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1"
              break
            default:
              acceptHeader =
                "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8"
          }
          const headers = {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
            Accept: acceptHeader,
            "Accept-Language": "en-US,en;q=0.9",
          }

          const request = HttpClientRequest.get(params.url).pipe(HttpClientRequest.setHeaders(headers))

          // Disable native redirect following and follow each hop manually so
          // every redirect target is re-checked against the SSRF blocklist.
          const fetchWithSsrf = (req: HttpClientRequest.HttpClientRequest) => redirectLoop(http, req, MAX_REDIRECTS)

          // Retry with honest UA if blocked by Cloudflare bot detection (TLS fingerprint mismatch)
          const response = yield* fetchWithSsrf(request)
            .pipe(
              Effect.flatMap((res) => {
                if (res.status === 403 && res.headers["cf-mitigated"] === "challenge") {
                  return fetchWithSsrf(
                    HttpClientRequest.get(params.url).pipe(
                      HttpClientRequest.setHeaders({ ...headers, "User-Agent": "gyccode" }),
                    ),
                  )
                }
                return Effect.succeed(res)
              }),
              Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(new Error("Request timed out")) }),
            )
            .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }))

          // Check content length
          const contentLength = response.headers["content-length"]
          if (contentLength && parseInt(contentLength) > MAX_RESPONSE_SIZE) {
            throw new Error("Response too large (exceeds 5MB limit)")
          }

          const arrayBuffer = yield* response.arrayBuffer
          if (arrayBuffer.byteLength > MAX_RESPONSE_SIZE) {
            throw new Error("Response too large (exceeds 5MB limit)")
          }

          const contentType = response.headers["content-type"] || ""
          const mime = contentType.split(";")[0]?.trim().toLowerCase() || ""
          const title = `${params.url} (${contentType})`

          if (isImageAttachment(mime)) {
            const base64Content = Buffer.from(arrayBuffer).toString("base64")
            return {
              title,
              output: "Image fetched successfully",
              metadata: {},
              attachments: [
                {
                  type: "file" as const,
                  mime,
                  url: `data:${mime};base64,${base64Content}`,
                },
              ],
            }
          }

          const content = new TextDecoder().decode(arrayBuffer)

          // Summarize large text responses with a cheap model when a summarizer
          // is available in context (aligned with reference agent's Haiku-based
          // WebFetch summarization). Falls back to raw content otherwise.
          const summarizer = (ctx.extra?.["summarizer"] as Summarizer | undefined) ?? (async (text: string) => text)

          // Handle content based on requested format and actual content type
          switch (params.format) {
            case "markdown":
              if (contentType.includes("text/html")) {
                const markdown = convertHTMLToMarkdown(content)
                return {
                  output: yield* Effect.promise(() => summarizeText(markdown, summarizer)),
                  title,
                  metadata: {},
                }
              }
              return {
                output: yield* Effect.promise(() => summarizeText(content, summarizer)),
                title,
                metadata: {},
              }

            case "text":
              if (contentType.includes("text/html")) {
                return {
                  output: yield* Effect.promise(() => summarizeText(extractTextFromHTML(content), summarizer)),
                  title,
                  metadata: {},
                }
              }
              return {
                output: yield* Effect.promise(() => summarizeText(content, summarizer)),
                title,
                metadata: {},
              }

            case "html":
              return { output: content, title, metadata: {} }

            default:
              return { output: content, title, metadata: {} }
          }
        }).pipe(Effect.orDie),
    }
  }),
)

function extractTextFromHTML(html: string) {
  let text = ""
  let skipDepth = 0

  const parser = new Parser({
    onopentag(name) {
      if (skipDepth > 0 || ["script", "style", "noscript", "iframe", "object", "embed"].includes(name)) {
        skipDepth++
      }
    },
    ontext(input) {
      if (skipDepth === 0) text += input
    },
    onclosetag() {
      if (skipDepth > 0) skipDepth--
    },
  })

  parser.write(html)
  parser.end()

  return text.trim()
}

function convertHTMLToMarkdown(html: string): string {
  const turndownService = new TurndownService({
    headingStyle: "atx",
    hr: "---",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    emDelimiter: "*",
  })
  turndownService.remove(["script", "style", "meta", "link"])
  return turndownService.turndown(html)
}

