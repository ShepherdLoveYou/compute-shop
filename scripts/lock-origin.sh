#!/usr/bin/env bash
# Lock down the Sub2API origin behind Caddy's X-Origin-Auth check and sync CORS with Pages.
# Safe to run repeatedly (idempotent). Run on the origin server (Ubuntu + Docker + Caddy).
#
# Usage:
#   sudo ORIGIN_DOMAIN=origin.example.com ./scripts/lock-origin.sh "<ORIGIN_AUTH_SECRET>"
#
# Arguments / environment:
#   $1 (required)            ORIGIN_AUTH_SECRET shared with Pages secret ORIGIN_AUTH_SECRET
#   ORIGIN_DOMAIN (required) Origin domain WITHOUT https://, e.g. origin.example.com
#   MAIN_ORIGIN (optional)   Main Pages origin for CORS, default https://compute-shop.pages.dev
#   SITE_NAME (optional)     Display site name, default 算力小铺
set -euo pipefail

SEC="${1:-}"
ORIGIN_DOMAIN="${ORIGIN_DOMAIN:-}"
MAIN_ORIGIN="${MAIN_ORIGIN:-https://compute-shop.pages.dev}"
SITE_NAME="${SITE_NAME:-算力小铺}"
TS="$(date +%Y%m%d%H%M%S)"

if [[ -z "$SEC" ]]; then
  echo "用法：sudo ORIGIN_DOMAIN=origin.example.com $0 <ORIGIN_AUTH_SECRET>" >&2
  exit 1
fi
if [[ -z "$ORIGIN_DOMAIN" ]]; then
  echo "错误：请通过环境变量 ORIGIN_DOMAIN 指定源站域名（不含 https://），例如 origin.example.com" >&2
  exit 1
fi
if [[ "$ORIGIN_DOMAIN" == *://* || "$ORIGIN_DOMAIN" == */* ]]; then
  echo "错误：ORIGIN_DOMAIN 不应包含协议或路径，只写域名本身（如 origin.example.com）" >&2
  exit 1
fi

CONFIG="/opt/sub2api/data/config.yaml"
if [[ ! -f "$CONFIG" ]]; then
  echo "错误：找不到 Sub2API 配置文件 $CONFIG" >&2
  exit 1
fi

echo "== backup & update CORS in $CONFIG =="
sudo cp "$CONFIG" "${CONFIG}.bak.${TS}"
sudo python3 - "$CONFIG" "$MAIN_ORIGIN" <<'PY'
import re
import sys

path, main_origin = sys.argv[1], sys.argv[2]
with open(path, encoding='utf-8') as f:
    lines = f.read().splitlines()

# Remove existing top-level cors: block so re-running stays idempotent.
out = []
skipping = False
for line in lines:
    if re.match(r'^cors\s*:', line):
        skipping = True
        continue
    if skipping:
        # Keep skipping indented lines and comments inside the cors block.
        if line.strip() == '' or line.startswith(' ') or line.startswith('\t') or line.lstrip().startswith('#'):
            continue
        skipping = False
    out.append(line)

while out and out[-1].strip() == '':
    out.pop()

out.extend([
    '',
    'cors:',
    '  allowed_origins:',
    f'    - {main_origin}',
    '  allow_credentials: true',
])
with open(path, 'w', encoding='utf-8') as f:
    f.write('\n'.join(out) + '\n')
print('cors.allowed_origins updated:', main_origin)
PY
sudo tail -n 6 "$CONFIG"

echo "== restart sub2api compose stack =="
cd /opt/sub2api && sudo docker compose up -d

echo "== wait for http://127.0.0.1:8080/health =="
HEALTH_OK=0
for i in $(seq 1 30); do
  c="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/health || true)"
  if [[ "$c" == "200" ]]; then
    echo "health 200 after $((i * 2))s"
    HEALTH_OK=1
    break
  fi
  sleep 2
done
if [[ "$HEALTH_OK" != "1" ]]; then
  echo "错误：Sub2API /health 在超时时间内未返回 200，已中止 Caddy 变更" >&2
  exit 1
fi

echo "== write origin-lock Caddyfile for ${ORIGIN_DOMAIN} (site: ${SITE_NAME}) =="
sudo cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak.${TS}"
TMP_CADDY="$(mktemp)"
cat > "$TMP_CADDY" <<EOF
${ORIGIN_DOMAIN} {
    route {
        @health path /health
        handle @health {
            reverse_proxy 127.0.0.1:8080 {
                flush_interval -1
            }
        }
        @authorized header X-Origin-Auth ${SEC}
        handle @authorized {
            reverse_proxy 127.0.0.1:8080 {
                flush_interval -1
            }
        }
        respond 403 {
            body "Forbidden"
            close
        }
    }
}
EOF
sudo mv "$TMP_CADDY" /etc/caddy/Caddyfile
sudo chmod 644 /etc/caddy/Caddyfile

sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
sleep 2

NO_KEY_CODE="$(curl -sk -o /dev/null -w '%{http_code}' "https://${ORIGIN_DOMAIN}/" || true)"
HEALTH_CODE="$(curl -sk -o /dev/null -w '%{http_code}' "https://${ORIGIN_DOMAIN}/health" || true)"
echo "============================================================"
echo "无密钥访问 https://${ORIGIN_DOMAIN}/ -> HTTP ${NO_KEY_CODE}（期望 403）"
echo "健康检查 https://${ORIGIN_DOMAIN}/health -> HTTP ${HEALTH_CODE}（期望 200）"
if [[ "$NO_KEY_CODE" != "403" || "$HEALTH_CODE" != "200" ]]; then
  echo "警告：检查未完全符合预期，请检查 Caddy 日志与 DNS 解析。" >&2
  exit 1
fi
echo "源站密钥锁已生效（备份后缀 .bak.${TS}）。"
