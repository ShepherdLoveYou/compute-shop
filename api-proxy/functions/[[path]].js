// Pages Function: reverse-proxy inference/model endpoints to the Sub2API origin on OCI.
// Only public gateway paths are exposed; admin/user-console paths are blocked (404).
// The origin base URL is configured via Pages environment variable ORIGIN_URL.

const ALLOWED_PREFIXES = ['/v1/', '/backend-api/codex/'];
const ALLOWED_EXACT = ['/v1/models', '/health'];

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

  const allowed = ALLOWED_EXACT.includes(path) || ALLOWED_PREFIXES.some((p) => path.startsWith(p));
  if (!allowed || path.includes('..')) {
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

  const upstream = await fetch(upstreamBase + path + url.search, init);
  const rh = new Headers(upstream.headers);
  for (const h of ['set-cookie', 'x-frame-options', 'content-security-policy', 'server', 'cf-ray']) {
    rh.delete(h);
  }
  rh.set('Cache-Control', 'no-store');

  return new Response(upstream.body, { status: upstream.status, headers: rh });
}
