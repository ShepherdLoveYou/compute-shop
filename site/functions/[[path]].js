// Pages Function on the main domain: proxy the Sub2API user console & its user APIs
// (everything except static landing assets and admin paths) to the OCI origin.
// The origin enforces X-Origin-Auth; the secret is provided via Pages secret ORIGIN_AUTH_SECRET.
// The origin base URL is configured via Pages environment variable ORIGIN_URL.

const BLOCKED_PREFIXES = ['/api/v1/admin', '/admin', '/setup', '/home'];
const STATIC_PAGES = new Set(['/', '/index.html', '/docs', '/docs.html', '/favicon.svg', '/manifest.webmanifest']);
const STATIC_EXT_RE = /\.(css|mjs|js|map|svg|png|jpe?g|webp|ico|webmanifest|woff2?|ttf)$/i;

// Decode percent-encoding repeatedly (handles double-encoded bypasses like %2561dmin),
// normalize backslashes/slashes, and reject malformed or traversal-like paths.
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

function isBlocked(normPath) {
  const lower = normPath.toLowerCase();
  if (lower.includes('..')) return true;
  return BLOCKED_PREFIXES.some((p) => lower === p || lower.startsWith(p + '/') || lower.startsWith(p));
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
  if (!normPath || isBlocked(normPath)) {
    return new Response(JSON.stringify({ error: { message: 'not found', type: 'not_found' } }), {
      status: 404,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  // Static storefront routes come from Pages; console routes (/login, /keys, ...)
  // and upstream SPA assets fall through to the origin proxy below.
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (STATIC_PAGES.has(path)) {
      return context.next();
    }
    if (path.startsWith('/assets/') || path.startsWith('/fonts/') || STATIC_EXT_RE.test(path)) {
      const asset = await context.next();
      const ct = asset.headers.get('content-type') || '';
      // Pages SPA fallback answers unknown paths with index.html (200 text/html);
      // reject that so upstream assets/routes are proxied instead.
      if (asset.status === 200 && !ct.includes('text/html')) return asset;
    }
  }

  const headers = new Headers(req.headers);
  headers.delete('host');
  headers.set('X-Origin-Auth', context.env.ORIGIN_AUTH_SECRET || '');
  headers.set('X-Forwarded-Host', url.host);
  headers.set('X-Forwarded-Proto', 'https');

  const init = { method: req.method, headers, redirect: 'manual' };
  if (!['GET', 'HEAD'].includes(req.method)) init.body = req.body;

  const upstream = await fetch(upstreamBase + normPath + url.search, init);
  const rh = new Headers(upstream.headers);
  for (const h of ['x-frame-options', 'content-security-policy']) rh.delete(h);
  return new Response(upstream.body, { status: upstream.status, headers: rh });
}
