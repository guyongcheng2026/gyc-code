import * as vscode from "vscode";
import { WebSocket } from "ws";

let socket: WebSocket | undefined;
let outputChannel: vscode.OutputChannel;

export function activate(context: vscode.ExtensionContext): void {
  outputChannel = vscode.window.createOutputChannel("gyccode");
  context.subscriptions.push(outputChannel);

  context.subscriptions.push(
    vscode.commands.registerCommand("gyccode.connect", async () => {
      const configured = vscode.workspace.getConfiguration("gyccode").get<string>("acpUrl", "ws://localhost:4096");
      const url = await vscode.window.showInputBox({
        prompt: "gyccode ACP 服务器地址（先在终端运行 `gyc acp --port 4096`）",
        value: configured,
      });
      if (!url) return;
      if (socket) {
        socket.removeAllListeners();
        socket.close();
      }
      socket = new WebSocket(url);
      socket.onopen = () => {
        outputChannel.appendLine(`[gyccode] connected to ${url}`);
        void vscode.window.showInformationMessage("gyccode ACP 已连接");
      };
      socket.onmessage = (event) => {
        outputChannel.appendLine(`[gyccode] << ${event.data}`);
      };
      socket.onerror = (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        outputChannel.appendLine(`[gyccode] error: ${msg}`);
        void vscode.window.showErrorMessage(`gyccode ACP 连接失败：${msg}`);
      };
      socket.onclose = () => {
        outputChannel.appendLine("[gyccode] disconnected");
        socket = undefined;
      };
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("gyccode.send", async () => {
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        void vscode.window.showWarningMessage("gyccode ACP 未连接，请先执行 gyccode.connect");
        return;
      }
      const content = await vscode.window.showInputBox({ prompt: "发送给 gyccode 的消息" });
      if (!content) return;
      const message = JSON.stringify({ type: "message", content, ts: Date.now() });
      socket.send(message);
      outputChannel.appendLine(`[gyccode] >> ${content}`);
    }),
  );

  outputChannel.appendLine("[gyccode] 扩展已激活。先在终端运行 `gyc acp --port 4096`，再执行 gyccode.connect 连接。");
}

export function deactivate(): void {
  socket?.close();
  outputChannel?.dispose();
}
