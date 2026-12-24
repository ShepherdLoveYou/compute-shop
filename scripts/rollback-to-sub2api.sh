#!/usr/bin/env bash
# One-click rollback from New API back to Sub2API on the OCI origin server.
# - Disables New API Codex channels (type=57) immediately to stop OAuth refreshes.
# - Exports the freshest Codex OAuth key JSON from New API Postgres `new_api.channels.key`
#   and syncs access_token/refresh_token/id_token/chatgpt_account_id/expires_at back into
#   Sub2API `accounts.id=1` credentials JSONB (never prints tokens).
# - Stops new-api container (never removes Sub2API data volumes), points Caddy 443 back
#   to 127.0.0.1:8080 with /health unauthenticated, starts Sub2API, restores legacy SMTP bridge.
# Run as root: sudo /opt/newapi/rollback-to-sub2api.sh
set -euo pipefail

if [[ "$(id -u)" != "0" ]]; then
  echo "请用 root 或 sudo 运行本脚本" >&2
  exit 1
fi

PG_CONTAINER="${PG_CONTAINER:-sub2api-postgres}"
PRIVATE_DIR="/root/private-migration"
mkdir -p "$PRIVATE_DIR"
chmod 700 "$PRIVATE_DIR"

echo "== 1. Disable New API Codex channels & export freshest OAuth credentials from new_api DB =="
PG_USER="$(docker exec "$PG_CONTAINER" printenv POSTGRES_USER 2>/dev/null || echo sub2api)"
docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d new_api -v ON_ERROR_STOP=1 -c \
  "UPDATE channels SET status = 2 WHERE type = 57;" >/dev/null || true

python3 - <<'PY_SYNC'
import json, os, subprocess

pg_container = os.environ.get('PG_CONTAINER', 'sub2api-postgres')
pg_user = subprocess.check_output(
    ['docker', 'exec', pg_container, 'printenv', 'POSTGRES_USER'],
    text=True, stderr=subprocess.DEVNULL
).strip() or 'sub2api'

out = subprocess.run(
    ['docker', 'exec', pg_container, 'psql', '-U', pg_user, '-d', 'new_api', '-At', '-c',
     "SELECT key FROM channels WHERE type=57 AND COALESCE(key,'') <> '' "
     "ORDER BY id DESC LIMIT 1;"],
    capture_output=True, text=True, timeout=30
)
key_text = (out.stdout or '').strip()
priv_dir = '/root/private-migration'
os.makedirs(priv_dir, mode=0o700, exist_ok=True)

def lit(obj):
    s = json.dumps(obj, ensure_ascii=False, separators=(',', ':')).replace("'", "''")
    return "'" + s + "'::jsonb"

if key_text and key_text.startswith('{'):
    obj = json.loads(key_text)
    at = str(obj.get('access_token') or '')
    rt = str(obj.get('refresh_token') or '')
    if at and rt:
        merges = [
            f"'access_token', {lit(at)}",
            f"'refresh_token', {lit(rt)}",
        ]
        if obj.get('id_token'):
            merges.append(f"'id_token', {lit(str(obj['id_token']))}")
        if obj.get('account_id'):
            merges.append(f"'chatgpt_account_id', {lit(str(obj['account_id']))}")
        if obj.get('expired'):
            merges.append(f"'expires_at', {lit(str(obj['expired']))}")
        sql = (
            "UPDATE accounts SET credentials = COALESCE(credentials, '{}'::jsonb) || jsonb_build_object("
            + ', '.join(merges) + "), updated_at = now() WHERE id = 1;\n"
        )
        sql_path = os.path.join(priv_dir, 'sync-creds.sql')
        with open(sql_path, 'w', encoding='utf-8') as f:
            f.write(sql)
        os.chmod(sql_path, 0o600)
        print('Prepared OAuth credentials sync-back SQL (token values withheld).')
    else:
        print('WARN: Exported channel key lacks access_token/refresh_token; keeping Sub2API existing credentials.')
else:
    print('WARN: No Codex channel key found in new_api DB; keeping Sub2API existing credentials.')
PY_SYNC

echo "== 2. Stop new-api container (preserve container and data) =="
docker stop -t 15 new-api 2>/dev/null || true

echo "== 3. Apply OAuth credentials sync-back into Sub2API Postgres =="
if [ -f "$PRIVATE_DIR/sync-creds.sql" ]; then
  docker cp "$PRIVATE_DIR/sync-creds.sql" "$PG_CONTAINER:/tmp/sync-creds-rollback.sql"
  docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d sub2api -v ON_ERROR_STOP=1 -f /tmp/sync-creds-rollback.sql
  docker exec "$PG_CONTAINER" rm -f /tmp/sync-creds-rollback.sql || true
  rm -f "$PRIVATE_DIR/sync-creds.sql"
  echo "OAuth credentials written back to Sub2API accounts.id=1."
fi

echo "== 4. Point Caddy 443 upstream back to 127.0.0.1:8080 (/health unauthenticated) =="
cp /etc/caddy/Caddyfile "$PRIVATE_DIR/Caddyfile.before-rollback-$(date -u +%Y%m%d%H%M%S)"
python3 - <<'PY_CADDY'
p = '/etc/caddy/Caddyfile'
s = open(p, encoding='utf-8').read()
s = s.replace('127.0.0.1:8081', '127.0.0.1:8080')
s = s.replace('@health path /api/status', '@health path /health')
open(p, 'w', encoding='utf-8').write(s)
PY_CADDY
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy

echo "== 5. Start Sub2API container & restore legacy SMTP bridge units =="
if docker inspect sub2api >/dev/null 2>&1; then
  docker start sub2api >/dev/null || true
else
  (cd /opt/sub2api && docker compose up -d sub2api)
fi

systemctl disable --now newapi-smtp-bridge-check.timer newapi-smtp-bridge.service 2>/dev/null || true
# Restore legacy ensure-synced.sh if we keep a backup copy
if [ -f /opt/smtp-bridge/ensure-sub2api-synced.sh ]; then
  cp /opt/smtp-bridge/ensure-sub2api-synced.sh /opt/smtp-bridge/ensure-synced.sh
  chmod 755 /opt/smtp-bridge/ensure-synced.sh
fi
systemctl daemon-reload
systemctl enable --now sub2api-smtp-bridge.service sub2api-smtp-bridge-check.timer 2>/dev/null || true

echo "== 6. Wait for Sub2API /health on 127.0.0.1:8080 =="
for i in $(seq 1 30); do
  code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/health || true)"
  if [ "$code" = "200" ]; then
    echo "Sub2API healthy again on 127.0.0.1:8080 (回滚源站切换完成)。"
    echo "提醒：若需恢复旧前端/旧 API 白名单，请在 Cloudflare Dashboard 对 compute-shop 与 csapi2 两个 Pages 项目执行 Rollback 到迁移前的 deployment。"
    exit 0
  fi
  sleep 2
done
echo "WARN: Sub2API /health 未在 60s 内返回 200，请检查 docker logs sub2api。" >&2
exit 1
