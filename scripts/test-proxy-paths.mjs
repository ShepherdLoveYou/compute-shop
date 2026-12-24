// Regression tests for path normalization and fail-closed routing in both Pages Functions.
// Pure Node 22 (no third-party deps, no network access — globalThis.fetch is stubbed).
// Usage: node scripts/test-proxy-paths.mjs
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mainModule = await import(pathToFileURL(path.join(ROOT, 'site/functions/[[path]].js')).href);
const apiModule = await import(pathToFileURL(path.join(ROOT, 'api-proxy/functions/[[path]].js')).href);

const ORIGIN = 'https://origin.example.com';
const fetchCalls = [];
const originalFetch = globalThis.fetch;

// Stub upstream fetch: record requested URL/headers and return a controllable Response.
globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url: String(url), init });
  return new Response(JSON.stringify({ upstream: true, url: String(url) }), {
    status: 200,
    headers: { 'content-type': 'application/json', 'x-origin-auth-echo': init?.headers?.get?.('X-Origin-Auth') || '' },
  });
};

async function runCase(onRequest, rawPath) {
  fetchCalls.length = 0;
  // Use a minimal request-like object so req.url preserves raw percent-encoded dot
  // segments verbatim (undici's Request constructor normalizes %2e%2e per WHATWG URL).
  const req = { url: 'https://edge.example.com' + rawPath, method: 'GET', headers: new Headers() };
  const ctx = {
    request: req,
    env: { ORIGIN_URL: ORIGIN + '/', ORIGIN_AUTH_SECRET: 'unit-test-origin-secret' },
    next: async () => new Response('<html>static landing</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  };
  let res;
  try {
    res = await onRequest(ctx);
  } catch (err) {
    return { threw: String(err?.stack || err), status: -1, fetchCount: fetchCalls.length, calls: [] };
  }
  // Consume body so streams clean up.
  await res.arrayBuffer();
  return { threw: null, status: res.status, fetchCount: fetchCalls.length, calls: fetchCalls.map((c) => c.url) };
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

const mainBlockedCases = [
  ['/api/v1/%61dmin/settings', 'single-encoded admin'],
  ['/api/v1/%61dmin/users', 'single-encoded admin users'],
  ['/%73etup/status', 'single-encoded setup'],
  ['/ADMIN', 'uppercase ADMIN'],
  ['/%61dmin', 'encoded /admin'],
  ['/api/v1/admin/settings', 'literal admin API'],
  ['/admin/anything', 'literal /admin/'],
  ['/setup', 'literal /setup'],
  ['/home', 'literal /home'],
  ['/api/v1/%2561dmin/settings', 'double-encoded admin (%2561)'],
  ['/api/v1/%252e%252e/admin/settings', 'double-encoded dot traversal'],
  ['/api/v1/%2e%2e/admin/settings', 'encoded dot traversal'],
  ['/api/v1%5cadmin/settings', 'encoded backslash separator (%5c)'],
  ['/api/v1%255cadmin/settings', 'double-encoded backslash (%255c)'],
  ['/api/v1/%00admin', 'NUL byte in path'],
  ['/api/v1/%E0%A4%A', 'malformed UTF-8 percent-encoding'],
];

for (const [p, label] of mainBlockedCases) {
  const r = await runCase(mainModule.onRequest, p);
  check(`main edge 404 & no upstream: ${p} (${label})`, r.threw === null && r.status === 404 && r.fetchCount === 0,
    `status=${r.status} fetchCalls=${r.fetchCount}${r.threw ? ' err=' + r.threw.split('\n')[0] : ''}`);
}

const mainAllowedCases = [
  ['/login', `${ORIGIN}/login`],
  ['/api/v1/settings/public', `${ORIGIN}/api/v1/settings/public`],
  ['/api/v1/keys', `${ORIGIN}/api/v1/keys`],
  ['/api/v1/settings/public?page=1', `${ORIGIN}/api/v1/settings/public?page=1`],
];
for (const [p, expectedUpstream] of mainAllowedCases) {
  const r = await runCase(mainModule.onRequest, p);
  check(`main allowed & proxied to upstream: ${p}`, r.threw === null && r.status === 200 && r.fetchCount === 1 && r.calls[0] === expectedUpstream,
    `status=${r.status} calls=${JSON.stringify(r.calls)}`);
}

// Static whitelist still served from Pages via context.next() without upstream fetch.
for (const p of ['/', '/docs']) {
  const r = await runCase(mainModule.onRequest, p);
  check(`main static whitelist via context.next(): ${p}`, r.threw === null && r.status === 200 && r.fetchCount === 0,
    `status=${r.status} fetchCalls=${r.fetchCount}`);
}

const apiBlockedCases = [
  ['/api/v1/auth/login', 'auth login not whitelisted'],
  ['/admin', 'admin not whitelisted'],
  ['/v1/%2e%2e/admin', 'encoded dot traversal'],
  ['/v1/%2e%2e%2f..%2fadmin', 'encoded slash + dot traversal'],
  ['/v1/%252e%252e/admin', 'double-encoded dot traversal'],
  ['/v1/%2E%2E/admin', 'uppercase hex %2E traversal'],
  ['//admin', 'leading double slash'],
  ['/%2e/admin', 'hidden leading dot segment'],
  ['/v1/%2e%2e%5cadmin', 'encoded dot + backslash traversal'],
  ['/api/v1/%E0%A4%A', 'malformed percent-encoding (main-style path)'],
  ['/v1/%E0%A4%A', 'malformed percent-encoding (under /v1/)'],
];
for (const [p, label] of apiBlockedCases) {
  const r = await runCase(apiModule.onRequest, p);
  check(`api edge 404 & no upstream: ${p} (${label})`, r.threw === null && r.status === 404 && r.fetchCount === 0,
    `status=${r.status} fetchCalls=${r.fetchCount}${r.threw ? ' err=' + r.threw.split('\n')[0] : ''}`);
}

const apiAllowedCases = [
  ['/v1/models', `${ORIGIN}/v1/models`],
  ['/v1/models?x=1', `${ORIGIN}/v1/models?x=1`],
  ['/v1/chat/completions', `${ORIGIN}/v1/chat/completions`],
  ['/backend-api/codex/responses', `${ORIGIN}/backend-api/codex/responses`],
  ['/health', `${ORIGIN}/health`],
];
for (const [p, expectedUpstream] of apiAllowedCases) {
  const r = await runCase(apiModule.onRequest, p);
  check(`api allowed & proxied to upstream: ${p}`, r.threw === null && r.status === 200 && r.fetchCount === 1 && r.calls[0] === expectedUpstream,
    `status=${r.status} calls=${JSON.stringify(r.calls)}`);
}

globalThis.fetch = originalFetch;

const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
