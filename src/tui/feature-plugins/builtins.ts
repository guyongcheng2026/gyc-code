import type { TuiPlugin, TuiPluginModule } from "@gyccode/protocol/plugin/tui"
import HomeFooter from "./home/footer"
import HomeTips from "./home/tips"
import SidebarContext from "./sidebar/context"
import SidebarCwd from "./sidebar/cwd"
import SidebarFiles from "./sidebar/files"
import SidebarFooter from "./sidebar/footer"
import SidebarGoal from "./sidebar/goal"
import SidebarInstructions from "./sidebar/instructions"
import SidebarLsp from "./sidebar/lsp"
import SidebarMcp from "./sidebar/mcp"
import SidebarTodo from "./sidebar/todo"
import CoreCommands from "./system/core-commands"
import DiffViewer from "./system/diff-viewer"
import Notifications from "./system/notifications"
import PluginManager from "./system/plugins"
import WhichKey from "./system/which-key"

export type BuiltinTuiPlugin = Omit<TuiPluginModule, "id"> & {
  id: string
  tui: TuiPlugin
  enabled?: boolean
}

export function createBuiltinPlugins(options: { experimentalEventSystem: boolean }): BuiltinTuiPlugin[] {
  return [
    HomeFooter,
    HomeTips,
    SidebarContext,
    SidebarCwd,
    SidebarInstructions,
    SidebarMcp,
    SidebarLsp,
    SidebarTodo,
    SidebarGoal,
    SidebarFiles,
    SidebarFooter,
    CoreCommands,
    Notifications,
    PluginManager,
    WhichKey,
    DiffViewer,
  ]
}
