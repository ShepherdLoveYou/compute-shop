#!/usr/bin/env bash
# Write/apply the origin-locked Caddyfile for New API (or rollback Sub2API) + Epusdt loopback filter.
# Safe to run repeatedly (idempotent). Never prints the X-Origin-Auth secret.
#
# Usage on origin server:
#   sudo ORIGIN_DOMAIN=147-5-116-85.sslip.io ORIGIN_SECRET_FILE=/path/to/ORIGIN-SECRET.txt \
#        UPSTREAM_PORT=8081 bash scripts/lock-origin.sh
#   # or pass secret as $1 (avoid on shared terminals due to shell history)
set -euo pipefail

ORIGIN_DOMAIN="${ORIGIN_DOMAIN:-147-5-116-85.sslip.io}"
UPSTREAM_PORT="${UPSTREAM_PORT:-8081}"
EPUSDT_UPSTREAM_PORT="${EPUSDT_UPSTREAM_PORT:-8000}"
EPUSDT_FILTER_PORT="${EPUSDT_FILTER_PORT:-8001}"
CODEX_SHIM_PORT="${CODEX_SHIM_PORT:-18082}"
CODEX_DOCKER_GW="${CODEX_DOCKER_GW:-}"
APPLY="${APPLY:-1}"

if [[ -z "$CODEX_DOCKER_GW" ]] && command -v docker >/dev/null 2>&1; then
  CODEX_DOCKER_GW="$(sudo docker network inspect sub2api_sub2api-network --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}' 2>/dev/null || true)"
fi
CODEX_DOCKER_GW="${CODEX_DOCKER_GW:-172.18.0.1}"

SEC="${1:-${ORIGIN_AUTH_SECRET:-}}"
if [[ -z "$SEC" && -n "${ORIGIN_SECRET_FILE:-}" && -f "${ORIGIN_SECRET_FILE}" ]]; then
  SEC="$(sed -n '2p' "${ORIGIN_SECRET_FILE}" | tr -d '\r\n')"
fi
if [[ -z "$SEC" ]]; then
  echo "错误：请提供 ORIGIN_SECRET_FILE（第2行 hex 密钥）或参数 \$1。" >&2
  exit 1
fi

if [[ "$UPSTREAM_PORT" == "8080" ]]; then
  HEALTH_PATH="${HEALTH_PATH:-/health}"
else
  HEALTH_PATH="${HEALTH_PATH:-/api/status}"
fi

CADDY_FILE="${CADDY_FILE:-/etc/caddy/Caddyfile}"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
TMP="$(mktemp)"
chmod 600 "$TMP"
cat > "$TMP" <<EOF
${ORIGIN_DOMAIN} {
    encode zstd gzip
    route {
        @health path ${HEALTH_PATH}
        handle @health {
            map {http.request.header.CF-Connecting-IP} {origin_cf_ip} {
                "" {remote_host}
                default {http.request.header.CF-Connecting-IP}
            }
            map {http.request.header.X-Real-Client-IP} {origin_client_ip} {
                "" {origin_cf_ip}
                default {http.request.header.X-Real-Client-IP}
            }
            reverse_proxy 127.0.0.1:${UPSTREAM_PORT} {
                flush_interval -1
                header_up X-Forwarded-Proto https
                header_up X-Real-IP {origin_client_ip}
                header_up X-Forwarded-For {origin_client_ip}
            }
        }
        @authorized header X-Origin-Auth ${SEC}
        handle @authorized {
            map {http.request.header.CF-Connecting-IP} {origin_cf_ip} {
                "" {remote_host}
                default {http.request.header.CF-Connecting-IP}
            }
            map {http.request.header.X-Real-Client-IP} {origin_client_ip} {
                "" {origin_cf_ip}
                default {http.request.header.X-Real-Client-IP}
            }
            reverse_proxy 127.0.0.1:${UPSTREAM_PORT} {
                flush_interval -1
                header_up X-Forwarded-Proto https
                header_up X-Real-IP {origin_client_ip}
                header_up X-Forwarded-For {origin_client_ip}
            }
        }
        respond 403 {
            body "Forbidden"
            close
        }
    }
}

http://:${EPUSDT_FILTER_PORT} {
    bind 127.0.0.1
    route {
        @adminBlocked path /admin /admin/* /install /install/* /api/install /api/install/*
        handle @adminBlocked {
            respond 404
        }
        handle {
            reverse_proxy 127.0.0.1:${EPUSDT_UPSTREAM_PORT} {
                flush_interval -1
                header_up X-Forwarded-Proto https
                header_up X-Forwarded-Host pay.alphacrisis.com
            }
        }
    }
}

# Codex upstream SSE header normalizer (loopback + docker bridge gateway ONLY, never public NIC).
# chatgpt.com/backend-api/codex/responses returns SSE without a Content-Type header, which breaks
# New API rc.53 chat_completions_to_responses bridge content-type sniffing. Only /backend-api/codex/* allowed.
http://127.0.0.1:${CODEX_SHIM_PORT} {
    bind 127.0.0.1
    route {
        @codexPath path /backend-api/codex/*
        handle @codexPath {
            reverse_proxy https://chatgpt.com {
                header_up Host chatgpt.com
                header_down Content-Type "text/event-stream"
                flush_interval -1
                transport http {
                    tls_server_name chatgpt.com
                }
            }
        }
        handle {
            respond 404
        }
    }
}

http://${CODEX_DOCKER_GW}:${CODEX_SHIM_PORT} {
    bind ${CODEX_DOCKER_GW}
    route {
        @codexPath path /backend-api/codex/*
        handle @codexPath {
            reverse_proxy https://chatgpt.com {
                header_up Host chatgpt.com
                header_down Content-Type "text/event-stream"
                flush_interval -1
                transport http {
                    tls_server_name chatgpt.com
                }
            }
        }
        handle {
            respond 404
        }
    }
}
EOF

if [[ "$APPLY" != "1" ]]; then
  cat "$TMP" | sed -E 's#(@authorized header X-Origin-Auth ).*#\1<redacted>#'
  rm -f "$TMP"
  exit 0
fi

sudo cp "$CADDY_FILE" "${CADDY_FILE}.bak.${TS}" 2>/dev/null || true
sudo install -m 644 -o root -g root "$TMP" "$CADDY_FILE"
rm -f "$TMP"
sudo caddy validate --config "$CADDY_FILE"
sudo systemctl reload caddy
echo "Caddyfile updated (upstream=127.0.0.1:${UPSTREAM_PORT}, health=${HEALTH_PATH}, epusdt filter=127.0.0.1:${EPUSDT_FILTER_PORT}); backup suffix .bak.${TS}"
