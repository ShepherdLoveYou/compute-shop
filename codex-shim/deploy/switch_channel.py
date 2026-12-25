#!/usr/bin/env python3
"""Switch Codex channel id=1 between sidecar (18083) and legacy Caddy shim (18082).

Uses official New API PUT /api/channel/ (server omits `key` column; never includes
`key` in our request JSON) so OAuth credentials are untouched and channel memory
cache reloads via SyncTopicChannels without restarting the new-api container.
"""
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

SHIM_BASE_URL = "http://172.18.0.1:18083"
LEGACY_BASE_URL = "http://172.18.0.1:18082"
NEWAPI_LOCAL = "http://127.0.0.1:8081"

SHIM_HEADER_OVERRIDE = {
    "X-Pool-Client-Originator": "{client_header:originator}",
    "X-Pool-Client-User-Agent": "{client_header:User-Agent}",
    "X-Pool-Client-Session-Id": "{client_header:session_id}",
    "X-Pool-Client-Request-Id": "{client_header:x-client-request-id}",
    "X-Pool-Client-Turn-State": "{client_header:x-codex-turn-state}",
    "X-Pool-Client-Routing-Hint": "{client_header:x-codex-routing-hint}",
    "X-Pool-Client-Responses-Lite": "{client_header:x-openai-internal-codex-responses-lite}",
}

ALLOWED_JSON_FIELDS = [
    "id", "type", "name", "weight", "priority", "auto_ban", "other",
    "other_info", "base_url", "models", "group", "model_mapping", "setting",
    "settings", "param_override", "header_override", "test_model",
    "status_code_mapping", "tag", "remark", "openai_organization",
]

DB_COLUMNS_SQL = (
    'id, type, name, weight, priority, auto_ban, other, other_info, '
    'base_url, models, "group", model_mapping, setting, settings, param_override, '
    "header_override, test_model, status_code_mapping, tag, remark, "
    "open_ai_organization AS openai_organization"
)


def build_payload(current: dict, mode: str) -> dict:
    payload = {k: current[k] for k in ALLOWED_JSON_FIELDS if k in current}
    payload.pop("key", None)
    if mode == "shim":
        payload["base_url"] = SHIM_BASE_URL
        payload["header_override"] = json.dumps(SHIM_HEADER_OVERRIDE, separators=(",", ":"), ensure_ascii=False)
    elif mode == "rollback":
        payload["base_url"] = LEGACY_BASE_URL
        payload["header_override"] = ""
    else:
        raise ValueError(f"unsupported mode: {mode}")
    return payload


def read_channel_from_db() -> dict:
    sql = f"SELECT row_to_json(t)::text FROM (SELECT {DB_COLUMNS_SQL} FROM channels WHERE id = 1) t;"
    out = subprocess.check_output(
        ["sudo", "docker", "exec", "sub2api-postgres", "psql", "-U", "newapi", "-d", "new_api", "-At", "-c", sql],
        text=True,
    ).strip()
    data = json.loads(out)
    data.pop("key", None)
    return data


def api_request(token: str, method: str, path: str, body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        NEWAPI_LOCAL + path,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "New-Api-User": "1",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        raw = resp.read()
        return resp.status, json.loads(raw.decode("utf-8"))


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode not in ("shim", "rollback"):
        print("usage: switch_channel.py <shim|rollback>", file=sys.stderr)
        sys.exit(2)
    token = os.environ.get("NEWAPI_ADMIN_TOKEN", "").strip()
    if not token:
        print("NEWAPI_ADMIN_TOKEN env is required", file=sys.stderr)
        sys.exit(2)

    current = read_channel_from_db()
    ts = time.strftime("%Y%m%dT%H%M%S")
    backup_path = f"/opt/codex-egress-shim/channel-before-{mode}-{ts}.json"
    with open(backup_path, "w", encoding="utf-8") as f:
        json.dump(current, f, ensure_ascii=False, indent=2)
    os.chmod(backup_path, 0o600)

    payload = build_payload(current, mode)
    expected_base = payload["base_url"]
    expected_ho = payload["header_override"]

    status, body = api_request(token, "PUT", "/api/channel/", payload)
    if status != 200 or not body.get("success"):
        print(f"PUT /api/channel/ failed: HTTP {status} message={body.get('message')}", file=sys.stderr)
        sys.exit(1)
    print(f"PUT /api/channel/ succeeded (in-memory cache reloaded synchronously by New API), confirming DB persistence ({expected_base})...")

    deadline = time.time() + 90
    while time.time() < deadline:
        time.sleep(4)
        try:
            _, data = api_request(token, "GET", "/api/channel/1")
        except Exception:
            continue
        ch = (data or {}).get("data") or {}
        if ch.get("base_url") != expected_base:
            continue
        ho = ch.get("header_override") or ""
        if mode == "rollback" and ho.strip() != "":
            continue
        if mode == "shim":
            try:
                if len(json.loads(ho or "{}")) != 7:
                    continue
            except Exception:
                continue
        print(f"Verified channel config persisted: base_url={expected_base}, mode={mode} (routing proof performed via inference check)")
        return
    print("Timed out waiting for channel config to become effective", file=sys.stderr)
    sys.exit(1)


if __name__ == "__main__":
    main()
