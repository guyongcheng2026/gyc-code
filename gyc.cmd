@echo off
setlocal
:: 优先使用随安装包携带的 Node 运行时
if exist "%~dp0node\node.exe" (
    set "GYC_NODE=%~dp0node\node.exe"
) else if exist "%ProgramFiles%\nodejs\node.exe" (
    set "GYC_NODE=%ProgramFiles%\nodejs\node.exe"
)
:: 通过 Node 运行 bin/gyc 启动器
"%GYC_NODE%" "%~dp0bin\gyc" %*
endlocal
