// site/functions/[[path]].js
// compute-shop.pages.dev main domain: full reverse proxy to New API SPA + API.
// Blocks /setup page and non-GET /api/setup (and encoded variants).
// GET /api/setup returns setup-completed status so the frontend init-check hook never retries 404 in a loop.
const BLOCKED_EXACT = new Set(['/setup', '/api/setup']);

function normalizePath(rawPath) {
  let p = rawPath;
  for (let i = 0; i < 5; i++) {
    let decoded;
    try { decoded = decodeURIComponent(p); } catch { return null; }
    if (decoded === p) break;
    p = decoded;
  }
  if (/%00/i.test(p) || /[\x00-\x1f\x7f]/.test(p)) return null;
  p = p.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!p.startsWith('/') || p.includes('..') || /%2e/i.test(p)) return null;
  return p;
}

function getRawPathname(requestUrl, fallbackPath) {
  const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*(\/[^?#]*)?/.exec(requestUrl || '');
  return m ? (m[1] || '/') : fallbackPath;
}

function json404() {
  return new Response(JSON.stringify({ error: { message: 'not found' } }), {
    status: 404,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function copyUpstreamHeaders(upstream, isApi) {
  const rh = new Headers();
  for (const [k, v] of upstream.headers) {
    const lk = k.toLowerCase();
    if (['set-cookie', 'connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length', 'x-frame-options'].includes(lk)) continue;
    rh.append(k, v);
  }
  if (typeof upstream.headers.getSetCookie === 'function') {
    for (const c of upstream.headers.getSetCookie()) rh.append('Set-Cookie', c);
  }
  if (isApi) rh.set('Cache-Control', 'no-store');
  return rh;
}

async function normalizeUpstreamResponse(upstream, isApi) {
  // New API's rate-limit middleware aborts with HTTP 429 and an EMPTY body.
  // The SPA error interceptor only toasts when message/error.message exists; without it the button silently does nothing.
  if (upstream.status !== 429) {
    return new Response(upstream.body, {
      status: upstream.status,
      headers: copyUpstreamHeaders(upstream, isApi),
    });
  }
  const rh = copyUpstreamHeaders(upstream, isApi);
  rh.set('Cache-Control', 'no-store');
  rh.set('Content-Type', 'application/json; charset=utf-8');

  let raw = '';
  try { raw = await upstream.text(); } catch {}
  const retryAfter = Number.parseInt(rh.get('retry-after') || '', 10);
  let msg = '操作太频繁，请稍后再试';
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    msg = retryAfter >= 90
      ? `操作太频繁，请约 ${Math.ceil(retryAfter / 60)} 分钟后再试`
      : `操作太频繁，请 ${Math.max(1, retryAfter)} 秒后再试`;
  }

  let payload = null;
  if (raw.trim()) {
    try { payload = JSON.parse(raw); } catch {}
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};
  const existingMsg = payload.message || payload.error?.message || msg;
  payload.success = false;
  payload.message = existingMsg;
  if (!payload.message_key) payload.message_key = existingMsg;
  payload.error = (payload.error && typeof payload.error === 'object') ? payload.error : {};
  if (!payload.error.message) payload.error.message = existingMsg;

  return new Response(JSON.stringify(payload), { status: 429, headers: rh });
}

export async function onRequest(context) {
  const req = context.request;
  const url = new URL(req.url);
  const upstreamBase = (context.env.ORIGIN_URL || '').replace(/\/$/, '');
  if (!upstreamBase) {
    return new Response(JSON.stringify({ error: { message: 'ORIGIN_URL is not configured' } }), {
      status: 503, headers: { 'Content-Type': 'application/json' },
    });
  }

  const normPath = normalizePath(getRawPathname(req.url, url.pathname));
  if (!normPath) return json404();
  const lower = normPath.toLowerCase().replace(/\/+$/, '') || '/';
  if (lower === '/api/setup' && (req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/setup') {
    return new Response(JSON.stringify({
      data: { status: true, root_init: false, database_type: '' },
      success: true,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
  if (BLOCKED_EXACT.has(lower)) return json404();

  const headers = new Headers(req.headers);
  headers.delete('host');
  headers.set('X-Origin-Auth', context.env.ORIGIN_AUTH_SECRET || '');
  headers.set('X-Forwarded-Host', url.host);
  headers.set('X-Forwarded-Proto', 'https');
  // Real client IP: only trust Cloudflare edge-injected cf-connecting-ip (overwrites any client-spoofed value).
  // Collapse XFF to a single clean IP so Caddy/New API login rate-limit buckets are per real visitor.
  const clientIp = (req.headers.get('cf-connecting-ip') || '').trim();
  headers.delete('X-Real-Client-IP');
  headers.delete('X-Forwarded-For');
  if (clientIp) {
    headers.set('X-Real-Client-IP', clientIp);
    headers.set('X-Forwarded-For', clientIp);
  }

  const init = { method: req.method, headers, redirect: 'manual' };
  if (!['GET', 'HEAD'].includes(req.method)) init.body = req.body;

  const upstream = await fetch(upstreamBase + normPath + url.search, init);
  return normalizeUpstreamResponse(upstream, normPath.startsWith('/api/'));
}
