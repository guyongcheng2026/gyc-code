import path from "node:path"

import { LANGUAGE_EXTENSIONS } from "../../gyccode/lsp/language"

export { LANGUAGE_EXTENSIONS }

export function filetype(input?: string) {
  if (!input) return "none"
  const language = LANGUAGE_EXTENSIONS[path.extname(input)]
  if (language !== undefined && ["typescriptreact", "javascriptreact", "javascript"].includes(language)) return "typescript"
  // 未识别的扩展名返回英文占位，避免 undefined 传给 diff/语法高亮组件导致文案不一致
  return language ?? "none"
}
