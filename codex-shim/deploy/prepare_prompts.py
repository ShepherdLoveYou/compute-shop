#!/usr/bin/env python3
"""Pre-populate prompts-cache.json from official Codex model catalog on OCI server.

Reads OAuth token from channels.key in memory only; never prints or logs it.
"""
import argparse
import json
import os
import re
import subprocess
import time
import urllib.request

POOL_SLUGS = [
    "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
    "gpt-6-sol", "gpt-6-luna", "gpt-6-astra",
    "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra",
    "gpt-6.3-astra", "codex-auto-review",
]
GITHUB_LATEST = "https://api.github.com/repos/openai/codex/releases/latest"


def extract_version_from_tag(tag: str) -> str:
    m = re.search(r"\d+\.\d+\.\d+", tag or "")
    if not m:
        raise ValueError(f"cannot extract version from tag: {tag!r}")
    return m.group(0)


def build_cache_json(models_payload: dict, client_version: str, default_slug: str) -> dict:
    templates = {}
    for m in models_payload.get("models") or []:
        slug = m.get("slug") or m.get("id") or ""
        mm = m.get("model_messages") or {}
        t = mm.get("instructions_template") or ""
        if not slug or not t.strip():
            continue
        templates[slug] = t
    if len(templates) < 8:
        raise ValueError(f"too few valid templates: {len(templates)}")
    return {
        "client_version": client_version,
        "fetched_at": int(time.time()),
        "default_template_slug": default_slug,
        "templates": templates,
    }


def http_json(url: str, headers: dict, timeout: int = 30) -> dict:
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", default="/opt/codex-egress-shim/prompts-cache.json")
    parser.add_argument("--default-slug", default="gpt-5.6-sol")
    args = parser.parse_args()

    raw_key = subprocess.check_output(
        ["sudo", "docker", "exec", "sub2api-postgres", "psql", "-U", "newapi", "-d", "new_api", "-At", "-c", "SELECT key FROM channels WHERE id=1;"],
        text=True,
    ).strip()
    oauth = json.loads(raw_key)
    token = oauth.get("access_token", "").strip()
    acct = oauth.get("account_id", "").strip()
    if not token or not acct:
        raise SystemExit("missing access_token or account_id in channel OAuth JSON")

    rel = http_json(GITHUB_LATEST, {"Accept": "application/vnd.github+json", "User-Agent": "codex-shim"})
    ver = extract_version_from_tag(rel.get("tag_name", ""))
    url = f"https://chatgpt.com/backend-api/codex/models?client_version={ver}"
    catalog = http_json(url, {
        "Authorization": f"Bearer {token}",
        "ChatGPT-Account-Id": acct,
        "User-Agent": f"codex-cli/{ver}",
        "Accept": "application/json",
    })
    cache = build_cache_json(catalog, ver, args.default_slug)

    tmp = args.output + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cache, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, args.output)
    present = sum(1 for s in POOL_SLUGS if s in cache["templates"])
    print(f"Wrote prompts cache: client_version={ver}, total_templates={len(cache['templates'])}, pool_coverage={present}/12")
    if present < 12:
        missing = [s for s in POOL_SLUGS if s not in cache["templates"]]
        print(f"WARNING missing pool slugs (will use default template fallback): {missing}")


if __name__ == "__main__":
    main()
