#!/usr/bin/env bash
set -euo pipefail
SEC="$1"
echo "== restore good config =="
sudo cp /root/sub2api.config.yaml.bak /opt/sub2api/data/config.yaml
python3 - "$SEC" <<'PY'
p='/opt/sub2api/data/config.yaml'
s=open(p).read().rstrip('\n')
s += '\n\ncors:\n  allowed_origins:\n    - https://compute-shop.pages.dev\n    - https://147-5-116-85.sslip.io\n  allow_credentials: true\n'
open(p,'w').write(s)
print('config tail ok')
PY
sudo tail -6 /opt/sub2api/data/config.yaml

echo "== restart container =="
cd /opt/sub2api && sudo docker compose -f docker-compose.yml up -d 2>&1 | tail -2
for i in $(seq 1 30); do
  c=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8080/health || true)
  [ "$c" = "200" ] && { echo "health 200 after $((i*2))s"; break; }
  sleep 2
done

echo "== update settings =="
python3 - <<'PY'
import json, urllib.request
B='http://127.0.0.1:8080'
env={}
for line in open('/opt/sub2api/.env'):
    if '=' in line and not line.startswith('#'):
        k,v=line.rstrip('\n').split('=',1); env[k]=v
req=urllib.request.Request(B+'/api/v1/auth/login', data=json.dumps({'email':env['ADMIN_EMAIL'],'password':env['ADMIN_PASSWORD']}).encode(), headers={'Content-Type':'application/json'})
tok=json.load(urllib.request.urlopen(req))['data']['access_token']
upd={'doc_url':'https://compute-shop.pages.dev/docs','home_content':'https://compute-shop.pages.dev/?theme=dark&lang=zh','site_name':'算力小铺'}
r=urllib.request.Request(B+'/api/v1/admin/settings', data=json.dumps(upd).encode(), headers={'Content-Type':'application/json','Authorization':'Bearer '+tok}, method='PUT')
res=urllib.request.urlopen(r); print('settings PUT status', res.status)
PY

echo "== lock origin Caddy =="
sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-origin2
cat > /tmp/Caddyfile.new <<EOF
147-5-116-85.sslip.io {
    route {
        @health path /health
        handle @health {
            reverse_proxy 127.0.0.1:8080 {
                flush_interval -1
            }
        }
        @authorized header X-Origin-Auth $SEC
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
sudo mv /tmp/Caddyfile.new /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile 2>&1 | tail -1
sudo systemctl reload caddy
sleep 2
echo "origin no-key status: $(curl -sk -o /dev/null -w '%{http_code}' https://147-5-116-85.sslip.io/)"
echo "origin health status: $(curl -sk -o /dev/null -w '%{http_code}' https://147-5-116-85.sslip.io/health)"
