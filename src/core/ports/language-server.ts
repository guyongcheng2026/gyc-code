/**
 * 语言服务器端口接口，供 core 层 file-mutation 使用，
 * 避免 core 层直接依赖 gyccode/lsp 应用层，根除 core ↔ gyccode 循环依赖。
 */
import { Context, Effect } from "effect"

export interface LanguageServer {
  readonly touchFile: (
    input: string,
    diagnostics?: "document" | "full",
  ) => Effect.Effect<void>
}

export class LanguageServerService extends Context.Service<LanguageServerService, LanguageServer>()(
  "@gyccode/core/ports/LanguageServer",
) {}
