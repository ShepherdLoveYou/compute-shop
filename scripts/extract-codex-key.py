#!/usr/bin/env python3
"""Convert Sub2API accounts.id=1 credentials JSON into New API Codex OAuthKey JSON.

Usage:
  python3 scripts/extract-codex-key.py <input-json-path-or-> <output-oauthkey-json-path>

- Input may be {"credentials": {...}} or the raw credentials object itself.
- Pure Python standard library. Output file mode 0600. Never prints token values.
"""
import base64
import json
import os
import sys
from datetime import datetime, timezone


def jwt_payload(tok: str) -> dict:
    try:
        part = tok.split('.')[1]
        part += '=' * (-len(part) % 4)
        return json.loads(base64.urlsafe_b64decode(part.encode('ascii')))
    except Exception:
        return {}


def main() -> int:
    if len(sys.argv) < 3:
        print('Usage: extract-codex-key.py <input-json-or-> <output-json>', file=sys.stderr)
        return 2
    src, dst = sys.argv[1], sys.argv[2]
    raw_text = sys.stdin.read() if src == '-' else open(src, encoding='utf-8').read()
    raw = json.loads(raw_text)
    creds = raw.get('credentials', raw) if isinstance(raw, dict) else {}
    if isinstance(creds, str):
        creds = json.loads(creds)

    at = str(creds.get('access_token') or '').strip()
    rt = str(creds.get('refresh_token') or '').strip()
    claims = jwt_payload(at)
    auth_claim = claims.get('https://api.openai.com/auth', {}) or {}
    acct_id = str(creds.get('chatgpt_account_id') or auth_claim.get('chatgpt_account_id') or '').strip()

    raw_exp = str(creds.get('expires_at') or '').strip()
    expired = ''
    if raw_exp:
        try:
            if raw_exp.replace('.', '', 1).isdigit():
                ts = float(raw_exp)
                if ts > 1e11:
                    ts = ts / 1000.0
                expired = datetime.fromtimestamp(ts, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
            else:
                datetime.fromisoformat(raw_exp.replace('Z', '+00:00'))
                expired = raw_exp
        except Exception:
            expired = ''
    if not expired and claims.get('exp'):
        expired = datetime.fromtimestamp(int(claims['exp']), tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')

    if not at or not rt or not acct_id:
        print('Missing required OAuth fields (access_token / refresh_token / account_id)', file=sys.stderr)
        return 1

    out = {
        'id_token': creds.get('id_token') or '',
        'access_token': at,
        'refresh_token': rt,
        'account_id': acct_id,
        'last_refresh': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'email': creds.get('email') or '',
        'type': 'codex',
        'expired': expired or '',
    }
    os.makedirs(os.path.dirname(os.path.abspath(dst)), exist_ok=True)
    tmp = dst + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False, separators=(',', ':'))
    os.chmod(tmp, 0o600)
    os.replace(tmp, dst)
    os.chmod(dst, 0o600)
    # Only print non-sensitive field presence booleans and expiry timestamp.
    print('OK keys_present:', {k: bool(out[k]) for k in ('access_token', 'refresh_token', 'account_id', 'expired')}, 'expired=', expired)
    return 0


if __name__ == '__main__':
    sys.exit(main())
