// Pages Function: reverse-proxy inference/model endpoints to the Sub2API origin on OCI.
// Only public gateway paths are exposed; admin/user-console paths are blocked (404).
// The origin base URL is configured via Pages environment variable ORIGIN_URL.

const ALLOWED_PREFIXES = ['/v1/', '/backend-api/codex/'];
const ALLOWED_EXACT = ['/v1/models', '/health'];

// Decode percent-encoding repeatedly (up to 5 rounds), normalize backslashes and
// duplicate slashes, and reject traversal segments, residual %2e, NUL or control chars.
// Returns null when invalid so callers fail closed with 404.
function normalizePath(rawPath) {
  let p = rawPath;
  for (let i = 0; i < 5; i++) {
    let decoded;
    try {
      decoded = decodeURIComponent(p);
    } catch {
      return null; // malformed percent-encoding (URIError)
    }
    if (decoded === p) break;
    p = decoded;
  }
  if (/%00/i.test(p) || /[\x00-\x1f\x7f]/.test(p)) return null;
  p = p.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!p.startsWith('/') || p.includes('..') || /%2e/i.test(p)) return null;
  return p;
}

// Extract the raw (not URL-normalized) path component so encoded dot segments
// like %2e%2e are seen by normalizePath rather than silently collapsed by URL.
function getRawPathname(requestUrl, fallbackPath) {
  const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*(\/[^?#]*)?/.exec(requestUrl || '');
  return m ? (m[1] || '/') : fallbackPath;
}

export async function onRequest(context) {
  const req = context.request;
  const url = new URL(req.url);
  const path = url.pathname;
  const upstreamBase = (context.env.ORIGIN_URL || '').replace(/\/$/, '');

  if (!upstreamBase) {
    return new Response(JSON.stringify({ error: { message: 'ORIGIN_URL is not configured', type: 'configuration_error' } }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const normPath = normalizePath(getRawPathname(req.url, path));
  const allowed = normPath !== null && (ALLOWED_EXACT.includes(normPath) || ALLOWED_PREFIXES.some((p) => normPath.startsWith(p)));
  if (!allowed) {
    return new Response(JSON.stringify({ error: { message: 'not found', type: 'not_found' } }), {
      status: 404,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  const headers = new Headers(req.headers);
  // Strip edge-specific headers; pass a clean client identity to upstream
  headers.delete('host');
  headers.delete('cf-connecting-ip');
  headers.delete('cf-ipcountry');
  headers.delete('cf-ray');
  headers.delete('cf-visitor');
  headers.set('X-Forwarded-Host', url.host);
  headers.set('X-Forwarded-Proto', 'https');
  headers.set('X-Origin-Auth', context.env.ORIGIN_AUTH_SECRET || '');

  const init = { method: req.method, headers, redirect: 'manual' };
  if (!['GET', 'HEAD'].includes(req.method)) {
    const cl = Number(req.headers.get('content-length') || '0');
    if (cl > 25 * 1024 * 1024) {
      return new Response(JSON.stringify({ error: { message: 'request body too large', type: 'invalid_request_error' } }), {
        status: 413,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
    init.body = req.body;
  }

  const upstream = await fetch(upstreamBase + normPath + url.search, init);
  const rh = new Headers(upstream.headers);
  for (const h of ['set-cookie', 'x-frame-options', 'content-security-policy', 'server', 'cf-ray']) {
    rh.delete(h);
  }
  rh.set('Cache-Control', 'no-store');

  return new Response(upstream.body, { status: upstream.status, headers: rh });
}
