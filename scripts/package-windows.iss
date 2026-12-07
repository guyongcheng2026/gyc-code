; Inno Setup 脚本：gyc-code Windows 安装包
; 编译命令（在安装了 Inno Setup 的 Windows 机器上执行）：
;   iscc scripts/package-windows.iss
; 输出：releases\gyc-code-setup-x64.exe
;
; 前置条件：
; 1. 已执行 `bun run build` 生成 dist/
; 2. C:\gyc-code\node/ 下已解压 Node.js Windows 二进制（node.exe 等）
; 3. 已安装 Inno Setup 6（https://jrsoftware.org/）

#define MyAppName "gyc-code"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "gyc-code / 远光软件 DAP研发六部"
#define MyAppURL "https://github.com/guyongcheng2026/gyc-code"
#define MyAppExeName "gyc.cmd"

[Setup]
AppId={{6E1A3F2B-8C4D-4A1E-9F3B-7D2C1A4B6E8F}}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
AppUpdatesURL={#MyAppURL}
DefaultDirName={autopf}\gyc-code
DisableProgramGroupPage=yes
LicenseFile=
OutputDir=releases
OutputBaseFilename=gyc-code-setup-x64
Compression=lzma
SolidCompression=yes
PrivilegesRequired=admin

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "quicklaunchicon"; Description: "{cm:CreateQuickLaunchIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
; Node 运行时（随安装包携带，目标机无需预装 Node）
Source: "node\node.exe"; DestDir: "{app}\node"; Flags: ignoreversion
Source: "node\npm*"; DestDir: "{app}\node"; Flags: ignoreversion
Source: "node\npx*"; DestDir: "{app}\node"; Flags: ignoreversion
Source: "node\nodevars.bat"; DestDir: "{app}\node"; Flags: ignoreversion
Source: "node\LICENSE"; DestDir: "{app}\node"; Flags: ignoreversion
Source: "node\README.md"; DestDir: "{app}\node"; Flags: ignoreversion
Source: "node\CHANGELOG.md"; DestDir: "{app}\node"; Flags: ignoreversion
; 应用包（bun run build 产出）
Source: "dist\*"; DestDir: "{app}\dist"; Flags: ignoreversion recursesubdirs createallsubdirs
; 启动器
Source: "gyc.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "bin\gyc"; DestDir: "{app}\bin"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\{cm:UninstallProgram,{#MyAppName}}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\node"
Type: filesandordirs; Name: "{app}\dist"

[Code]
function InitializeSetup(): Boolean;
begin
  Result := True;
end;
