/**
 * 计算 autocomplete 的触发偏移。
 *
 * 背景：`onContentChange` 触发时，OpenTUI 的 `cursorOffset` 可能尚未同步——
 * 输入第一个字符时仍为 0。若直接 `if (offset === 0) return`，
 * 首次输入 "/" 会被静默吞掉：斜杠面板永远不弹且没有任何报错。
 *
 * 因此：当 rawOffset 为 0 而文本非空时，用文本长度作为兜底偏移；
 * 其余情况一律使用真实光标偏移（不改变既有行为）。
 */
export function resolveTriggerOffset(rawOffset: number, valueLength: number): number {
  if (rawOffset === 0 && valueLength > 0) return valueLength
  return rawOffset
}
