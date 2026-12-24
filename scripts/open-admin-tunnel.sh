#!/usr/bin/env bash
# SSH local port-forwards for New API admin (direct loopback fallback) and Epusdt admin console:
#   http://localhost:18080  -> 127.0.0.1:8081 (New API; normally accessed via https://cs-admin.alphacrisis.com)
#   http://localhost:18081  -> 127.0.0.1:8000 (Epusdt admin UI, then open /admin)
set -euo pipefail

NEWAPI_PORT="${ADMIN_LOCAL_PORT:-18080}"
EPUSDT_PORT="${EPUSDT_LOCAL_PORT:-18081}"

if [[ -z "${SUB2API_SSH_HOST:-}" || -z "${SUB2API_SSH_KEY:-}" ]]; then
  echo "错误：请先设置环境变量 SUB2API_SSH_HOST 和 SUB2API_SSH_KEY。" >&2
  echo "示例：" >&2
  echo "  export SUB2API_SSH_HOST='ubuntu@<服务器IP>'" >&2
  echo "  export SUB2API_SSH_KEY=\"\$HOME/.ssh/your-sub2api-key.pem\"" >&2
  exit 1
fi

if [[ ! -f "$SUB2API_SSH_KEY" ]]; then
  echo "错误：找不到 SSH 私钥文件：$SUB2API_SSH_KEY" >&2
  exit 1
fi

echo "============================================================"
echo " New API 直连转发：http://localhost:${NEWAPI_PORT}（正式请用 Access 保护域名）"
echo " Epusdt 管理后台：http://localhost:${EPUSDT_PORT}/admin"
echo " 保持窗口打开；按 Ctrl+C 停止隧道。"
echo "============================================================"
exec ssh -i "$SUB2API_SSH_KEY" -N \
  -L "${NEWAPI_PORT}:127.0.0.1:8081" \
  -L "${EPUSDT_PORT}:127.0.0.1:8000" \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes \
  "$SUB2API_SSH_HOST"
