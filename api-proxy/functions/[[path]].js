// api-proxy/functions/[[path]].js
// csapi2.pages.dev edge proxy: only /v1/* plus exact /api/user/epay/notify (GET/POST).
// The notify route verifies Epusdt v2.1.10 native signature (sign_type excluded from digest),
// then re-signs with go-epay rules (also excludes sign_type) before forwarding to New API origin.
import {
  verifyEpusdtCallback,
  buildGoEpaySignedParams,
} from '../lib/epay-translate.js';

const ALLOWED_PREFIXES = ['/v1/'];
const ALLOWED_EXACT = new Set(['/v1/models', '/api/user/epay/notify']);
const EPAY_NOTIFY_PATH = '/api/user/epay/notify';
const DEFAULT_EPAY_PID = '1000';
const MAX_BODY = 25 * 1024 * 1024;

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

function textResp(body, status = 200, extra = {}) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}

// Collect params and reject duplicate keys to prevent HPP signature bypass.
function collectParams(url, bodyText) {
  const params = {};
  const add = (k, v) => {
    if (Object.prototype.hasOwnProperty.call(params, k)) throw new Error('duplicate param');
    params[k] = v;
  };
  for (const [k, v] of url.searchParams) add(k, v);
  if (bodyText !== null) {
    for (const [k, v] of new URLSearchParams(bodyText)) add(k, v);
  }
  return params;
}

async function handleEpayNotify(context, upstreamBase) {
  const req = context.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' && req.method !== 'POST') return textResp('fail', 405);

  let bodyText = null;
  if (req.method === 'POST') {
    const ct = req.headers.get('content-type') || '';
    if (!ct.includes('application/x-www-form-urlencoded')) return textResp('fail');
    const buf = await req.arrayBuffer();
    if (buf.byteLength > 16384) return textResp('fail');
    bodyText = new TextDecoder().decode(buf);
  }

  let params;
  try {
    params = collectParams(url, bodyText);
  } catch {
    return textResp('fail');
  }

  const epayKey = context.env.EPAY_KEY || '';
  const expectedPid = context.env.EPAY_PID || DEFAULT_EPAY_PID;
  // 1. Fail-closed if key missing; 2. Verify native Epusdt signature (without sign_type in digest);
  // 3. Enforce pid and TRADE_SUCCESS before re-signing for go-epay.
  if (!epayKey || !verifyEpusdtCallback(params, epayKey)) return textResp('fail');
  if (params.pid !== String(expectedPid)) return textResp('fail');
  if (params.trade_status !== 'TRADE_SUCCESS') return textResp('fail');

  const signed = buildGoEpaySignedParams(params, epayKey);
  if (!signed) return textResp('fail');

  const qs = new URLSearchParams(signed).toString();
  const headers = new Headers();
  headers.set('X-Origin-Auth', context.env.ORIGIN_AUTH_SECRET || '');
  headers.set('X-Forwarded-Host', url.host);
  headers.set('X-Forwarded-Proto', 'https');
  const upstream = await fetch(`${upstreamBase}${EPAY_NOTIFY_PATH}?${qs}`, {
    method: 'GET', headers, redirect: 'manual',
  });
  const body = await upstream.text();
  return textResp(body, upstream.status);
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
  const allowed = normPath !== null &&
    (ALLOWED_EXACT.has(normPath) || ALLOWED_PREFIXES.some((p) => normPath.startsWith(p)));
  if (!allowed) {
    return new Response(JSON.stringify({ error: { message: 'not found' } }), {
      status: 404, headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  if (normPath === EPAY_NOTIFY_PATH) {
    return handleEpayNotify(context, upstreamBase);
  }

  const headers = new Headers(req.headers);
  const clientIp = (req.headers.get('cf-connecting-ip') || '').trim();
  headers.delete('host');
  headers.delete('cf-connecting-ip');
  headers.delete('cf-ipcountry');
  headers.delete('cf-ray');
  headers.delete('cf-visitor');
  headers.delete('X-Real-Client-IP');
  headers.delete('X-Forwarded-For');
  if (clientIp) {
    headers.set('X-Real-Client-IP', clientIp);
    headers.set('X-Forwarded-For', clientIp);
  }
  headers.set('X-Forwarded-Host', url.host);
  headers.set('X-Forwarded-Proto', 'https');
  headers.set('X-Origin-Auth', context.env.ORIGIN_AUTH_SECRET || '');

  const init = { method: req.method, headers, redirect: 'manual' };
  if (!['GET', 'HEAD'].includes(req.method)) {
    const cl = Number(req.headers.get('content-length') || '0');
    if (cl > MAX_BODY) {
      return new Response(JSON.stringify({ error: { message: 'request body too large' } }), {
        status: 413, headers: { 'Content-Type': 'application/json' },
      });
    }
    init.body = req.body;
  }

  const upstream = await fetch(upstreamBase + normPath + url.search, init);
  const rh = new Headers();
  for (const [k, v] of upstream.headers) {
    if (['set-cookie', 'x-frame-options', 'server', 'cf-ray', 'content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k.toLowerCase())) continue;
    rh.append(k, v);
  }
  rh.set('Cache-Control', 'no-store');
  if (upstream.status === 429) {
    // New API rate limiter returns empty 429 body; emit OpenAI-compatible error JSON for Codex CLI / SDKs.
    let raw = '';
    try { raw = await upstream.text(); } catch {}
    let payload = null;
    if (raw.trim()) { try { payload = JSON.parse(raw); } catch {} }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      payload = { error: { message: 'Rate limit exceeded, please retry after a moment', type: 'rate_limit_error', code: 'rate_limit_exceeded' } };
    } else if (!payload.error?.message && !payload.message) {
      payload = { error: { message: 'Rate limit exceeded, please retry after a moment', type: 'rate_limit_error', code: 'rate_limit_exceeded' } };
    }
    rh.set('Content-Type', 'application/json; charset=utf-8');
    return new Response(JSON.stringify(payload), { status: 429, headers: rh });
  }
  return new Response(upstream.body, { status: upstream.status, headers: rh });
}
