@echo off
chcp 65001 >nul
rem Double-click this file to open the admin tunnel on Windows.
rem Required env vars (set before launching):
rem   set SUB2API_SSH_HOST=ubuntu@SERVER_IP
rem   set SUB2API_SSH_KEY=C:\path\to\your-sub2api-key.pem
rem Optional: set ADMIN_LOCAL_PORT=18080
setlocal
if "%ADMIN_LOCAL_PORT%"=="" set "ADMIN_LOCAL_PORT=18080"

if "%SUB2API_SSH_HOST%"=="" goto :missing_env
if "%SUB2API_SSH_KEY%"=="" goto :missing_env

if not exist "%SUB2API_SSH_KEY%" (
  echo 错误：找不到 SSH 私钥文件：%SUB2API_SSH_KEY%
  pause
  exit /b 1
)

echo ============================================================
echo  管理后台地址：http://localhost:%ADMIN_LOCAL_PORT%
echo  请在使用管理后台期间保持本窗口不关闭。关闭窗口即停止隧道。
echo ============================================================
ssh -i "%SUB2API_SSH_KEY%" -N -L %ADMIN_LOCAL_PORT%:127.0.0.1:8080 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes %SUB2API_SSH_HOST%
pause
exit /b 0

:missing_env
echo 错误：请先设置环境变量 SUB2API_SSH_HOST 和 SUB2API_SSH_KEY。
echo 示例（在命令提示符中运行）：
echo   set SUB2API_SSH_HOST=ubuntu@^<服务器IP^>
echo   set SUB2API_SSH_KEY=C:\path\to\your-sub2api-key.pem
echo 可选：set ADMIN_LOCAL_PORT=18080
pause
exit /b 1
