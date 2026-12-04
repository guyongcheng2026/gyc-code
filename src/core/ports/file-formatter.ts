/**
 * 文件格式化端口接口，供 core 层 file-mutation 使用，
 * 避免 core 层直接依赖 gyccode/format 应用层，根除 core ↔ gyccode 循环依赖。
 */
import { Context, Effect } from "effect"

export interface FileFormatter {
  readonly file: (filepath: string) => Effect.Effect<boolean>
}

export class FileFormatterService extends Context.Service<FileFormatterService, FileFormatter>()(
  "@gyccode/core/ports/FileFormatter",
) {}
