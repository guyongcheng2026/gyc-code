// G4 远程环境管理：登记远程工作区、生成终端接入配置。
// 落盘 <root>/remote-env/workspaces.json（0o600），与 gyc serve/attach 配合使用。
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs"
import { join } from "node:path"

export type RemoteWorkspace = {
  name: string
  url: string
  note?: string
  createdAt: number
}

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

/** 创建以 root 为数据目录的远程环境管理器（root 可注入，便于测试）。 */
export function createRemoteEnv(root: string) {
  const dir = join(root, "remote-env")
  const file = join(dir, "workspaces.json")

  const read = (): RemoteWorkspace[] => {
    if (!existsSync(file)) return []
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown
      if (!Array.isArray(raw)) return []
      return raw.filter(
        (item): item is RemoteWorkspace =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as RemoteWorkspace).name === "string" &&
          typeof (item as RemoteWorkspace).url === "string",
      )
    } catch {
      return []
    }
  }

  const write = (list: RemoteWorkspace[]): void => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, JSON.stringify(list, null, 2), { mode: 0o600 })
    chmodSync(file, 0o600)
  }

  return {
    /** 列出已登记远程工作区（按创建时间升序）。 */
    list(): RemoteWorkspace[] {
      return read().sort((a, b) => a.createdAt - b.createdAt)
    },

    /** 登记远程工作区；同名覆盖，非法名称/URL 拒绝。 */
    add(input: { name: string; url: string; note?: string }): { ok: boolean; message: string } {
      const name = input.name.trim()
      const url = input.url.trim()
      if (!NAME_PATTERN.test(name)) {
        return { ok: false, message: "名称需为小写字母/数字/连字符（1-64 字符）" }
      }
      if (!/^https?:\/\/\S+$/i.test(url)) {
        return { ok: false, message: "URL 需以 http:// 或 https:// 开头" }
      }
      const list = read().filter((item) => item.name !== name)
      list.push({ name, url, ...(input.note ? { note: input.note } : {}), createdAt: Date.now() })
      write(list)
      return { ok: true, message: `已登记 ${name} -> ${url}` }
    },

    /** 移除登记；不存在返回 false。 */
    remove(name: string): boolean {
      const list = read()
      const next = list.filter((item) => item.name !== name)
      if (next.length === list.length) return false
      write(next)
      return true
    },

    /** 生成终端接入片段（供用户粘贴到 shell 配置）。 */
    terminalSetup(name: string): { ok: boolean; message: string; snippet?: string } {
      const item = read().find((entry) => entry.name === name)
      if (!item) return { ok: false, message: `未找到远程工作区：${name}` }
      const snippet = [
        `# gyccode remote: ${item.name}`,
        `export GYC_REMOTE_${item.name.toUpperCase().replace(/-/g, "_")}="${item.url}"`,
        `# 接入方式：gyc attach ${item.url}`,
      ].join("\n")
      return { ok: true, message: `已生成 ${name} 的终端配置片段`, snippet }
    },
  }
}
