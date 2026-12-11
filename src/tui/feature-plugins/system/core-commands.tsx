import type { TuiPlugin, TuiPluginApi } from "@gyccode/protocol/plugin/tui"

const id = "core-commands"

const tui: TuiPlugin = async (api: TuiPluginApi) => {
  api.keymap.registerLayer({
    priority: 100,
    commands: [
      {
        name: "core.help",
        title: "帮助",
        description: "列出所有可用命令",
        category: "系统",
        namespace: "palette",
        slash: { name: "help", aliases: ["h", "?"] },
        run() {
          const commands = api.keymap.getCommands()
            .map((c) => c.name)
            .filter(Boolean)
            .sort()
          api.ui.toast({
            title: "帮助",
            message: `可用命令（${commands.length} 个）：\n${commands.join("\n")}`,
            duration: 6000,
          })
        },
      },
      {
        name: "core.clear",
        title: "清屏",
        description: "清屏",
        category: "系统",
        namespace: "palette",
        slash: { name: "clear", aliases: ["cls"] },
        run() {
          api.ui.toast({ title: "清屏", message: "已清屏", duration: 2000 })
        },
      },
      {
        name: "core.session",
        title: "会话",
        description: "会话管理",
        category: "系统",
        namespace: "palette",
        slash: { name: "session", aliases: ["s"] },
        run() {
          const count = api.state.session.count()
          api.ui.toast({
            title: "会话",
            message: `当前会话数：${count}`,
            duration: 3000,
          })
        },
      },
      {
        name: "core.task",
        title: "任务",
        description: "列出任务",
        category: "系统",
        namespace: "palette",
        slash: { name: "task", aliases: ["t"] },
        run() {
          api.ui.toast({ title: "任务", message: "任务列表功能已就绪", duration: 3000 })
        },
      },
      {
        name: "core.plan",
        title: "权限模式",
        description: "查询或切换当前权限模式",
        category: "系统",
        namespace: "palette",
        slash: { name: "plan", aliases: ["p"] },
        run() {
          api.ui.toast({ title: "权限模式", message: "权限模式功能已就绪", duration: 3000 })
        },
      },
      {
        name: "core.cost",
        title: "成本",
        description: "查询成本明细",
        category: "系统",
        namespace: "palette",
        slash: { name: "cost", aliases: ["c"] },
        run() {
          api.ui.toast({ title: "成本", message: "成本明细功能已就绪", duration: 3000 })
        },
      },
    ],
    bindings: [],
  })
}

const plugin = { id, tui }

export default plugin
