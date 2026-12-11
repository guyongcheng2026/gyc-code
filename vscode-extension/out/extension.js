"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const ws_1 = require("ws");
let socket;
let outputChannel;
function activate(context) {
    outputChannel = vscode.window.createOutputChannel("gyccode");
    context.subscriptions.push(outputChannel);
    context.subscriptions.push(vscode.commands.registerCommand("gyccode.connect", async () => {
        const configured = vscode.workspace.getConfiguration("gyccode").get("acpUrl", "ws://localhost:4096");
        const url = await vscode.window.showInputBox({
            prompt: "gyccode ACP 服务器地址（先在终端运行 `gyc acp --port 4096`）",
            value: configured,
        });
        if (!url)
            return;
        if (socket) {
            socket.removeAllListeners();
            socket.close();
        }
        socket = new ws_1.WebSocket(url);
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
    }));
    context.subscriptions.push(vscode.commands.registerCommand("gyccode.send", async () => {
        if (!socket || socket.readyState !== ws_1.WebSocket.OPEN) {
            void vscode.window.showWarningMessage("gyccode ACP 未连接，请先执行 gyccode.connect");
            return;
        }
        const content = await vscode.window.showInputBox({ prompt: "发送给 gyccode 的消息" });
        if (!content)
            return;
        const message = JSON.stringify({ type: "message", content, ts: Date.now() });
        socket.send(message);
        outputChannel.appendLine(`[gyccode] >> ${content}`);
    }));
    outputChannel.appendLine("[gyccode] 扩展已激活。先在终端运行 `gyc acp --port 4096`，再执行 gyccode.connect 连接。");
}
function deactivate() {
    socket?.close();
    outputChannel?.dispose();
}
