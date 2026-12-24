#!/usr/bin/env bash
# Open an SSH local port-forward so the owner can open the Sub2API admin console
# at http://localhost:18080 (admin paths are intentionally NOT exposed publicly).
#
# Required environment variables:
#   SUB2API_SSH_HOST   SSH target, e.g. ubuntu@<服务器IP> (or user@hostname)
#   SUB2API_SSH_KEY    Path to the SSH private key file
# Optional:
#   ADMIN_LOCAL_PORT   Local forward port, default 18080
set -euo pipefail

PORT="${ADMIN_LOCAL_PORT:-18080}"

if [[ -z "${SUB2API_SSH_HOST:-}" || -z "${SUB2API_SSH_KEY:-}" ]]; then
  echo "错误：请先设置环境变量 SUB2API_SSH_HOST 和 SUB2API_SSH_KEY。" >&2
  echo "示例：" >&2
  echo "  export SUB2API_SSH_HOST='ubuntu@<服务器IP>'" >&2
  echo "  export SUB2API_SSH_KEY=\"\$HOME/.ssh/your-sub2api-key.pem\"" >&2
  echo "  # 可选：export ADMIN_LOCAL_PORT=18080" >&2
  exit 1
fi

if [[ ! -f "$SUB2API_SSH_KEY" ]]; then
  echo "错误：找不到 SSH 私钥文件：$SUB2API_SSH_KEY" >&2
  exit 1
fi

echo "============================================================"
echo " 管理后台地址：http://localhost:${PORT}"
echo " 请在保持本窗口不关闭的情况下使用管理后台。按 Ctrl+C 停止隧道。"
echo "============================================================"
exec ssh -i "$SUB2API_SSH_KEY" -N -L "${PORT}:127.0.0.1:8080" \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes \
  "$SUB2API_SSH_HOST"
