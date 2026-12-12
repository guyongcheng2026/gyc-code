import { InputRenderable, TextareaRenderable, type CliRenderer, type KeyEvent, type Renderable } from "@opentui/core"
import {
  registerBackspacePopsPendingSequence,
  registerBaseLayoutFallback,
  registerCommaBindings,
  registerEscapeClearsPendingSequence,
  registerManagedTextareaLayer,
  registerTimedLeader,
} from "@opentui/keymap/addons/opentui"
import { diag } from "./util/diag-log"
import { stringifyKeyStroke, type Binding } from "@opentui/keymap"
import {
  formatCommandBindings as formatCommandBindingsExtra,
  formatKeySequence as formatKeySequenceExtra,
} from "@opentui/keymap/extras"
import { KeymapProvider, useKeymap, useKeymapSelector, useBindings } from "@opentui/keymap/solid"
import { createEffect, createMemo, type Accessor } from "solid-js"
import { useTuiConfig } from "./config"
import { TuiKeybind } from "./config/keybind"
import { cachedRegex } from "./util/regex-cache"

export const LEADER_TOKEN = "leader"
export const GYCCODE_BASE_MODE = "base"
export const COMMAND_PALETTE_COMMAND = "command.palette.show"

const GYCCODE_MODE_KEY = "gyccode.mode"

export const GyccodeKeymapProvider = KeymapProvider
export const useGyccodeKeymap = useKeymap

export { useBindings, useKeymapSelector }

export type OpenTuiKeymap = ReturnType<typeof useKeymap>
type GyccodeModeStack = ReturnType<typeof createGyccodeModeStack>
type CommandSlashEntry = {
  display: string
  description?: string
  aliases?: string[]
  onSelect: () => void
}
type Command = ReturnType<OpenTuiKeymap["getCommands"]>[number]
type BindingLookup = {
  get(command: string): readonly Binding<Renderable, KeyEvent>[]
  gather(name: string, commands: readonly string[]): readonly Binding<Renderable, KeyEvent>[]
}
type FormatConfig = { keybinds: BindingLookup }
type ResolvedKeymapConfig = FormatConfig & { leader_timeout: number }

const modeStacks = new WeakMap<OpenTuiKeymap, GyccodeModeStack>()

function isVisiblePaletteCommand(command: Command) {
  return command.hidden !== true && command.name !== COMMAND_PALETTE_COMMAND
}

export function createGyccodeModeStack(keymap: OpenTuiKeymap) {
  keymap.setData(GYCCODE_MODE_KEY, GYCCODE_BASE_MODE)

  const offFields = keymap.registerLayerFields({
    mode(value, ctx) {
      ctx.require(GYCCODE_MODE_KEY, value)
    },
  })

  const stack: { id: symbol; mode: string }[] = []
  let disposed = false

  const update = () => {
    keymap.setData(GYCCODE_MODE_KEY, stack.at(-1)?.mode ?? GYCCODE_BASE_MODE)
  }

  const stackApi = {
    current() {
      return stack.at(-1)?.mode ?? GYCCODE_BASE_MODE
    },
    push(mode: string) {
      if (disposed) return () => {}
      const id = Symbol(mode)
      let active = true
      stack.push({ id, mode })
      update()

      return () => {
        if (!active) return
        active = false
        const index = stack.findIndex((item) => item.id === id)
        if (index !== -1) stack.splice(index, 1)
        update()
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      stack.length = 0
      offFields()
      keymap.setData(GYCCODE_MODE_KEY, undefined)
      modeStacks.delete(keymap)
    },
  }

  modeStacks.set(keymap, stackApi)
  return stackApi
}

export function useGyccodeModeStack() {
  return getGyccodeModeStack(useGyccodeKeymap())
}

export function getGyccodeModeStack(keymap: OpenTuiKeymap) {
  const value = modeStacks.get(keymap)
  if (!value) throw new Error("Gyccode mode stack is not registered for this keymap")
  return value
}

const KEY_ALIASES = {
  enter: "return",
  esc: "escape",
  pgdown: "pagedown",
  pgup: "pageup",
} as const

function expandKeyAliases(input: string) {
  const result = Object.entries(KEY_ALIASES).reduce(
    // 别名只有 KEY_ALIASES 里这 4 个字面量，模式集合是静态的，故走编译缓存
    // （此前每次按键都要 new RegExp ×4）。分隔符 \u0000 由 cachedRegex 内部处理。
    (acc, [alias, key]) =>
      acc.replace(cachedRegex(`(^|[+,\\s>])${alias}(?=$|[+,\\s<])`, "gi"), `$1${key}`),
    input,
  )
  if (result === input) return
  return result
}

function registerKeyAliases(keymap: OpenTuiKeymap) {
  return keymap.appendBindingExpander((ctx) => {
    const key = expandKeyAliases(ctx.input)
    if (!key) return
    return [{ key, displays: ctx.displays }]
  })
}

const inputCommands = [
  "input.move.left",
  "input.move.right",
  "input.move.up",
  "input.move.down",
  "input.select.left",
  "input.select.right",
  "input.select.up",
  "input.select.down",
  "input.line.home",
  "input.line.end",
  "input.select.line.home",
  "input.select.line.end",
  "input.visual.line.home",
  "input.visual.line.end",
  "input.select.visual.line.home",
  "input.select.visual.line.end",
  "input.buffer.home",
  "input.buffer.end",
  "input.select.buffer.home",
  "input.select.buffer.end",
  "input.delete.line",
  "input.delete.to.line.end",
  "input.delete.to.line.start",
  "input.backspace",
  "input.delete",
  "input.newline",
  "input.undo",
  "input.redo",
  "input.word.forward",
  "input.word.backward",
  "input.select.word.forward",
  "input.select.word.backward",
  "input.delete.word.forward",
  "input.delete.word.backward",
  "input.select.all",
  "input.submit",
] as const

function hasManagedTextareaFocus(renderer: CliRenderer) {
  const editor = renderer.currentFocusedEditor
  return editor instanceof TextareaRenderable && !(editor instanceof InputRenderable)
}

function leaderDisplay(config: FormatConfig) {
  const key = config.keybinds.get(LEADER_TOKEN)?.[0]?.key
  if (!key) return TuiKeybind.LeaderDefault
  return typeof key === "string" ? key : stringifyKeyStroke(key)
}

function leaderKey(config: FormatConfig) {
  return config.keybinds.get(LEADER_TOKEN)?.[0]?.key
}

function formatOptions(config: FormatConfig) {
  return {
    tokenDisplay: {
      [LEADER_TOKEN]: leaderDisplay(config),
    },
    keyNameAliases: {
      pageup: "pgup",
      pagedown: "pgdn",
      delete: "del",
    },
    modifierAliases: {
      meta: "alt",
    },
  } as const
}

export function formatKeySequence(parts: Parameters<typeof formatKeySequenceExtra>[0], config: FormatConfig) {
  return formatKeySequenceExtra(parts, formatOptions(config))
}

export function formatKeyBindings(bindings: Parameters<typeof formatCommandBindingsExtra>[0], config: FormatConfig) {
  return formatCommandBindingsExtra(bindings, formatOptions(config))
}

export function registerGyccodeKeymap(keymap: OpenTuiKeymap, renderer: CliRenderer, config: ResolvedKeymapConfig) {
  const modeStack = createGyccodeModeStack(keymap)
  const offCommaBindings = registerCommaBindings(keymap)
  const offAliasExpander = registerKeyAliases(keymap)
  const offBaseLayout = registerBaseLayoutFallback(keymap)
  const leader = leaderKey(config)
  const offLeader = leader
    ? registerTimedLeader(keymap, {
        trigger: leader,
        name: LEADER_TOKEN,
        timeoutMs: config.leader_timeout,
      })
    : () => {}
  const offEscape = registerEscapeClearsPendingSequence(keymap)
  const offBackspace = registerBackspacePopsPendingSequence(keymap)
  // 大写字母绑定（如 diff 的 "E"）：上游 normalizeKeyName 统一小写会丢掉大小写语义，
  // 导致按大写 E 不命中、按小写 e 反而误触发。此处前置解析为 shift+小写，显示仍用原字面量。
  const offUppercaseParser = keymap.prependBindingParser((ctx) => {
    const rest = ctx.input.slice(ctx.index)
    const match = /^((?:ctrl|control|shift|alt|option|meta|super|hyper)\+)*([A-Z])(?=$|[^A-Za-z0-9])/.exec(rest)
    const letter = match?.[2]
    if (!match || !letter) return
    let ctrl = false
    let shift = false
    let meta = false
    let superKey = false
    let hyper = false
    for (const modifier of (match[1] ?? "").split("+").filter(Boolean)) {
      if (modifier === "ctrl" || modifier === "control") ctrl = true
      else if (modifier === "shift") shift = true
      else if (modifier === "alt" || modifier === "option" || modifier === "meta") meta = true
      else if (modifier === "super") superKey = true
      else if (modifier === "hyper") hyper = true
    }
    return {
      parts: [
        ctx.parseObjectKey(
          { name: letter.toLowerCase(), ctrl, shift: true, meta, super: superKey, hyper: hyper || undefined },
          { display: match[0] },
        ),
      ],
      nextIndex: ctx.index + match[0].length,
    }
  })
  // leader 等待后续键期间，宽容处理修饰残留：用户按住 ctrl+x 后可能未松 ctrl，
  // 或按大写 M（shift+m）。此时归一化出无 ctrl/shift 的候选键，保证 <leader>m 命中；
  // 无 pending leader 时不贡献候选，全局按键行为不变。
  const offLeaderFlex = leader
    ? keymap.prependEventMatchResolver((event, ctx) => {
        if (keymap.getPendingSequence()[0]?.tokenName !== LEADER_TOKEN) return
        // 仅当残留修饰键可能导致命中失败时才介入；纯字母键走正常绑定解析
        if (!event.shift && !event.ctrl && !event.meta && !event.super && !event.hyper) return
        return [
          ctx.resolveKey({
            name: event.name,
            ctrl: false,
            shift: false,
            meta: event.meta,
            super: event.super ?? false,
            hyper: event.hyper,
          }),
        ]
      })
    : () => {}
  const offInputBindings = registerManagedTextareaLayer(keymap, renderer, {
    enabled: () => hasManagedTextareaFocus(renderer),
    bindings: config.keybinds.gather("input", inputCommands),
  })

  return () => {
    offInputBindings()
    offLeaderFlex()
    offUppercaseParser()
    offBackspace()
    offEscape()
    offLeader()
    offAliasExpander()
    offBaseLayout()
    offCommaBindings()
    modeStack.dispose()
  }
}

export function useLeaderActive(): Accessor<boolean> {
  return useKeymapSelector((keymap: OpenTuiKeymap) => keymap.getPendingSequence()[0]?.tokenName === LEADER_TOKEN)
}

export function useCommandShortcut(command: string): Accessor<string> {
  const config = useTuiConfig()
  return useKeymapSelector((keymap: OpenTuiKeymap) =>
    formatKeySequence(
      keymap.getCommandBindings({ visibility: "registered", commands: [command] }).get(command)?.[0]?.sequence,
      config,
    ),
  )
}

export function useCommandSlashes(): Accessor<readonly CommandSlashEntry[]> {
  const keymap = useGyccodeKeymap()
  const entries = useKeymapSelector((keymap: OpenTuiKeymap) =>
    keymap.getCommandEntries({
      visibility: "reachable",
      namespace: "palette",
      filter: isVisiblePaletteCommand,
    }),
  )
  // 诊断：keymap 层返回的原始条目数（区分「命令未注册/不可达」与「slashName 过滤后为空」）
  createEffect(() => {
    const raw = entries()
    diag("keymap.commandEntries", {
      count: raw.length,
      sample: raw.slice(0, 6).map((entry) => ({
        name: entry.command.name,
        slashName: (entry.command as { slashName?: unknown }).slashName,
      })),
    })
  })

  return createMemo<CommandSlashEntry[]>(() =>
    entries().flatMap((entry) => {
      const slashName = entry.command.slashName
      if (typeof slashName !== "string" || !slashName) return []
      const aliasList = Array.isArray(entry.command.slashAliases)
        ? entry.command.slashAliases.filter((alias): alias is string => typeof alias === "string")
        : []
      return {
        // 展示英文命令名，中文名降级为别名，/模型 与 /models 均可键入
        display: `/${aliasList[0] ?? slashName}`,
        description:
          typeof entry.command.desc === "string"
            ? entry.command.desc
            : typeof entry.command.title === "string"
              ? entry.command.title
              : undefined,
        aliases: [`/${slashName}`, ...aliasList.map((alias) => `/${alias}`)],
        onSelect: () => keymap.dispatchCommand(entry.command.name),
      }
    }),
  )
}
