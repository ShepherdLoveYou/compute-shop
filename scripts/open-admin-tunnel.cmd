@echo off
rem Double-click this file to open the admin tunnel on Windows.
rem Then open http://localhost:18080 in your browser.
setlocal
set "ROOT=%~dp0..\.."
set "KEY=%ROOT%\sub2api-oci\ssh\sub2api.key"
set /p IP=<"%ROOT%\sub2api-oci\public-ip.txt"
if "%ADMIN_LOCAL_PORT%"=="" set "ADMIN_LOCAL_PORT=18080"

echo ============================================================
echo  Admin console: http://localhost:%ADMIN_LOCAL_PORT%
if exist "%ROOT%\sub2api-oci\prod\ADMIN-CREDENTIALS.txt" type "%ROOT%\sub2api-oci\prod\ADMIN-CREDENTIALS.txt"
echo  Keep this window open while using the admin console. Close it to stop.
echo ============================================================
ssh -i "%KEY%" -N -L %ADMIN_LOCAL_PORT%:127.0.0.1:8080 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes ubuntu@%IP%
pause
