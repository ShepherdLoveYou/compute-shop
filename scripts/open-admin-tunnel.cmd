@echo off
chcp 65001 >nul
rem Double-click this file to open New API and Epusdt admin SSH forwards on Windows.
rem Required env vars (set before launching):
rem   set SUB2API_SSH_HOST=ubuntu@SERVER_IP
rem   set SUB2API_SSH_KEY=C:\path\to\your-sub2api-key.pem
rem Optional: set ADMIN_LOCAL_PORT=18080  and  set EPUSDT_LOCAL_PORT=18081
setlocal
if "%ADMIN_LOCAL_PORT%"=="" set "ADMIN_LOCAL_PORT=18080"
if "%EPUSDT_LOCAL_PORT%"=="" set "EPUSDT_LOCAL_PORT=18081"

if "%SUB2API_SSH_HOST%"=="" goto :missing_env
if "%SUB2API_SSH_KEY%"=="" goto :missing_env

if not exist "%SUB2API_SSH_KEY%" (
  echo 错误：找不到 SSH 私钥文件：%SUB2API_SSH_KEY%
  pause
  exit /b 1
)

echo ============================================================
echo  New API 直连转发：http://localhost:%ADMIN_LOCAL_PORT%（正式请用 Access 保护域名）
echo  Epusdt 管理后台：http://localhost:%EPUSDT_LOCAL_PORT%/admin
echo  保持本窗口打开，关闭窗口即停止隧道。
echo ============================================================
ssh -i "%SUB2API_SSH_KEY%" -N -L %ADMIN_LOCAL_PORT%:127.0.0.1:8081 -L %EPUSDT_LOCAL_PORT%:127.0.0.1:8000 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes %SUB2API_SSH_HOST%
pause
exit /b 0

:missing_env
echo 错误：请先设置环境变量 SUB2API_SSH_HOST 和 SUB2API_SSH_KEY。
pause
exit /b 1
