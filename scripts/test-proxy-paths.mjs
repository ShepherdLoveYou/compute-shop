// Unit tests for compute-shop & csapi2 Pages Functions and Epusdt<->go-epay signature translation.
// Pure Node 22 built-ins (node:assert semantics via custom check, node:crypto for independent MD5).
// globalThis.fetch is stubbed; no network access. Usage: node scripts/test-proxy-paths.mjs
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mainModule = await import(pathToFileURL(path.join(ROOT, 'site/functions/[[path]].js')).href);
const apiModule = await import(pathToFileURL(path.join(ROOT, 'api-proxy/functions/[[path]].js')).href);
const epayLib = await import(pathToFileURL(path.join(ROOT, 'api-proxy/lib/epay-translate.js')).href);

const ORIGIN = 'https://origin.example.com';
const ORIGIN_SECRET = 'unit-test-origin-secret';
const TEST_EPAY_KEY = 'unit-test-epay-key-9f8e7d6c5b4a';

const fetchCalls = [];
let customUpstreamHandler = null;
const originalFetch = globalThis.fetch;

globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url: String(url), init });
  if (customUpstreamHandler) return customUpstreamHandler(url, init);
  return new Response(JSON.stringify({ upstream: true, url: String(url) }), {
    status: 200,
    headers: { 'content-type': 'application/json', 'set-cookie': 'upstream_cookie=1; Path=/' },
  });
};

function makeReq(rawPath, method = 'GET', opts = {}) {
  const headers = new Headers(opts.headers || {});
  let body;
  if (opts.body !== undefined) {
    body = opts.body;
  }
  return {
    url: 'https://edge.example.com' + rawPath,
    method,
    headers,
    body,
    async arrayBuffer() {
      if (body === undefined || body === null) return new ArrayBuffer(0);
      const s = typeof body === 'string' ? body : String(body);
      return new TextEncoder().encode(s).buffer;
    },
  };
}

async function runCase(onRequest, rawPath, method = 'GET', opts = {}) {
  fetchCalls.length = 0;
  const env = {
    ORIGIN_URL: ORIGIN + '/',
    ORIGIN_AUTH_SECRET: ORIGIN_SECRET,
    EPAY_KEY: TEST_EPAY_KEY,
    ...(opts.envExtra || {}),
  };
  if (opts.noEpayKey) delete env.EPAY_KEY;
  const ctx = { request: makeReq(rawPath, method, opts), env };
  let res;
  try {
    res = await onRequest(ctx);
  } catch (err) {
    return { threw: String(err?.stack || err), status: -1, fetchCount: fetchCalls.length, calls: [], body: '' };
  }
  const body = await res.text();
  return {
    threw: null,
    status: res.status,
    headers: res.headers,
    fetchCount: fetchCalls.length,
    calls: fetchCalls.map((c) => ({ url: c.url, method: c.init?.method, headers: c.init?.headers })),
    body,
  };
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

function nodeMd5(s) {
  return createHash('md5').update(s, 'utf8').digest('hex');
}
function epusdtSign(params, secret = TEST_EPAY_KEY) {
  // Verified against Epusdt v2.1.10 source & live wire: sign_type is NOT in the MD5 digest.
  const parts = Object.entries(params)
    .filter(([k, v]) => k !== 'sign' && k !== 'signature' && k !== 'sign_type' && v !== '' && v != null)
    .map(([k, v]) => `${k}=${v}`)
    .sort();
  return nodeMd5(parts.join('&') + secret);
}
function goEpayExpectedSign(params, secret = TEST_EPAY_KEY) {
  const pairs = Object.entries(params)
    .filter(([k, v]) => k !== 'sign' && k !== 'sign_type' && v !== '' && v != null)
    .map(([k, v]) => [k, String(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`);
  return nodeMd5(pairs.join('&') + secret);
}

// 0. MD5 pure-JS implementation correctness against node:crypto
check('md5Hex RFC1321 empty vector', epayLib.md5Hex('') === 'd41d8cd98f00b204e9800998ecf8427e');
check('md5Hex RFC1321 "abc" vector', epayLib.md5Hex('abc') === '900150983cd24fb0d6963f7d28e17f72');
const longUnicode = '算力小铺Epusdt🚀'.repeat(100) + '中文混合abc123'.repeat(37);
check('md5Hex long UTF-8 unicode matches node:crypto', epayLib.md5Hex(longUnicode) === nodeMd5(longUnicode));

// 1. Main domain blocked: /setup & /api/setup variants and malformed/traversal encodings
const mainBlockedCases = [
  ['/setup', 'literal /setup'],
  ['/setup/', 'trailing slash /setup/'],
  ['//setup', 'double leading slash'],
  ['/%73etup', 'encoded s in setup'],
  ['/%2573etup', 'double-encoded setup'],
  ['/%61pi/setup', 'encoded a in /api/setup'],
  ['/API/SETUP', 'uppercase /API/SETUP'],
  ['/Api/Setup/', 'mixed-case with slash'],
  ['/api%5csetup', 'encoded backslash setup (GET)'],
  ['/%2573etup', 'double-encoded setup'],
  ['/api%5csetup', 'encoded backslash setup'],
  ['/v1/%2e%2e/setup', 'dot traversal to /setup'],
  ['/v1/%2e%2e%2fapi%2fsetup', 'encoded slash traversal'],
  ['/v1/%252e%252e/api/setup', 'double-encoded traversal'],
  ['/setup%00', 'NUL byte'],
  ['/api/%E0%A4%A', 'malformed UTF-8 percent-encoding'],
];
for (const [p, label] of mainBlockedCases) {
  const r = await runCase(mainModule.onRequest, p);
  check(`main 404 & zero upstream: ${p} (${label})`,
    r.threw === null && r.status === 404 && r.fetchCount === 0,
    `status=${r.status} fetchCalls=${r.fetchCount}`);
}
{
  // GET canonical /api/setup must return setup-completed 200 with zero upstream calls (prevents SPA infinite 404 polling)
  const r = await runCase(mainModule.onRequest, '/api/setup', 'GET');
  const j = JSON.parse(r.body || '{}');
  check('main GET /api/setup returns 200 status:true without upstream',
    r.status === 200 && r.fetchCount === 0 && j.success === true && j.data?.status === true, `status=${r.status}`);
  // POST /api/setup must STILL be blocked 404 with zero upstream calls
  const rp = await runCase(mainModule.onRequest, '/api/setup', 'POST', { body: '{"username":"evil"}' });
  check('main POST /api/setup remains blocked 404', rp.status === 404 && rp.fetchCount === 0, `status=${rp.status}`);
  // 429 with empty body must be converted to friendly JSON with message + error.message + Retry-After preserved
  customUpstreamHandler = async () => new Response('', {
    status: 429,
    headers: { 'retry-after': '871', 'content-type': 'application/json' },
  });
  const r429 = await runCase(mainModule.onRequest, '/api/user/login', 'POST', { body: '{}' });
  customUpstreamHandler = null;
  const j429 = JSON.parse(r429.body || '{}');
  check('main empty 429 enriched with Chinese message and retry-after',
    r429.status === 429 && j429.success === false && j429.message.includes('分钟') && j429.error?.message === j429.message && r429.headers.get('retry-after') === '871',
    `status=${r429.status} body=${r429.body}`);
}

// 2. Main domain allowed: full proxy to New API with X-Origin-Auth, Cookie, Origin preserved
const mainAllowed = [
  ['/', 'GET'],
  ['/login', 'GET'],
  ['/register', 'GET'],
  ['/wallet', 'GET'],
  ['/keys', 'GET'],
  ['/usage-logs', 'GET'],
  ['/api/user/login', 'POST'],
  ['/api/user/pay', 'POST'],
  ['/assets/index-abc.js', 'GET'],
  ['/logo.png', 'GET'],
];
for (const [p, m] of mainAllowed) {
  const r = await runCase(mainModule.onRequest, p, m, {
    headers: { Cookie: 'refresh_token=abc123', Origin: 'https://compute-shop.pages.dev' },
  });
  const upstreamHdrs = r.calls[0]?.headers;
  check(`main proxied: ${m} ${p}`,
    r.threw === null && r.status === 200 && r.fetchCount === 1 &&
    r.calls[0].url === `${ORIGIN}${p}` &&
    upstreamHdrs?.get?.('X-Origin-Auth') === ORIGIN_SECRET &&
    upstreamHdrs?.get?.('Cookie') === 'refresh_token=abc123' &&
    upstreamHdrs?.get?.('Origin') === 'https://compute-shop.pages.dev' &&
    upstreamHdrs?.get?.('X-Forwarded-Proto') === 'https' &&
    r.headers.get('cache-control') === (p.startsWith('/api/') ? 'no-store' : r.headers.get('cache-control')),
    `status=${r.status} calls=${r.fetchCount} url=${r.calls[0]?.url}`);
}

customUpstreamHandler = async () => {
  const h = new Headers({ 'content-type': 'application/json' });
  h.append('Set-Cookie', 'session=a; HttpOnly; Path=/');
  h.append('Set-Cookie', 'refresh=b; HttpOnly; Path=/api/user/auth');
  return new Response('{"ok":true}', { status: 200, headers: h });
};
{
  const r = await runCase(mainModule.onRequest, '/api/user/login', 'POST');
  check('main preserves multiple upstream Set-Cookie headers',
    r.headers.getSetCookie().length === 2 && r.headers.getSetCookie()[0].startsWith('session=a'));
}
customUpstreamHandler = null;

// 3. csapi2 blocked paths (404 and zero upstream)
const apiBlocked = [
  '/', '/health', '/backend-api/codex/responses', '/api/status', '/api/user/login',
  '/api/user/epay/notify/anything', '/api/user/epay/notify/', '/API/USER/EPAY/NOTIFY',
  '/Admin', '/admin', '/api/token', '/v1/%2e%2e/api/user/epay/notify',
  '/v1/%2e%2e%2fapi/user/login', '/v1/%252e%252e/api/user/login', '/v1/%E0%A4%A',
  '/v1', '/V1/models',
];
for (const p of apiBlocked) {
  const r = await runCase(apiModule.onRequest, p);
  check(`csapi2 404 & zero upstream: ${p}`, r.threw === null && r.status === 404 && r.fetchCount === 0,
    `status=${r.status} fetchCalls=${r.fetchCount}`);
}

// 4. csapi2 /v1/* allowed
for (const p of ['/v1/models', '/v1/chat/completions', '/v1/responses', '/v1/responses/compact']) {
  customUpstreamHandler = async () => new Response('{}', {
    status: 200,
    headers: { 'content-type': 'application/json', 'set-cookie': 'x=y', server: 'upstream-nginx', 'x-frame-options': 'DENY' },
  });
  const r = await runCase(apiModule.onRequest, p, 'POST');
  customUpstreamHandler = null;
  check(`csapi2 allowed /v1 proxy & stripped headers: ${p}`,
    r.threw === null && r.status === 200 && r.fetchCount === 1 &&
    r.calls[0].url === `${ORIGIN}${p}` &&
    r.calls[0].headers.get('X-Origin-Auth') === ORIGIN_SECRET &&
    r.headers.get('set-cookie') === null && r.headers.get('server') === null && r.headers.get('x-frame-options') === null);
}
{
  const r = await runCase(apiModule.onRequest, '/v1/chat/completions', 'POST', {
    headers: { 'content-length': String(26 * 1024 * 1024) }, body: 'x',
  });
  check('csapi2 rejects >25MB body with 413 and zero upstream', r.status === 413 && r.fetchCount === 0);
}

// 4b. Trusted client IP headers: overwrite spoofed X-Real-Client-IP / XFF with CF edge cf-connecting-ip
{
  const spoof = {
    headers: {
      'X-Real-Client-IP': '6.6.6.6', 'X-Forwarded-For': '1.2.3.4, 5.5.5.5', 'CF-Connecting-IP': '203.0.113.50',
    },
  };
  const m1 = await runCase(mainModule.onRequest, '/api/user/login', 'POST', spoof);
  const mh = m1.calls[0]?.headers;
  check('main sets clean X-Real-Client-IP & single XFF from cf-connecting-ip (spoof rejected)',
    m1.status === 200 && mh?.get?.('X-Real-Client-IP') === '203.0.113.50' && mh?.get?.('X-Forwarded-For') === '203.0.113.50');

  const a1 = await runCase(apiModule.onRequest, '/v1/chat/completions', 'POST', spoof);
  const ah = a1.calls[0]?.headers;
  check('csapi2 sets clean X-Real-Client-IP & single XFF from cf-connecting-ip (spoof rejected, cf header stripped)',
    a1.status === 200 && ah?.get?.('X-Real-Client-IP') === '203.0.113.50' && ah?.get?.('X-Forwarded-For') === '203.0.113.50' &&
    ah?.get?.('cf-connecting-ip') === null);

  const noCf = { headers: { 'X-Real-Client-IP': '6.6.6.6', 'X-Forwarded-For': '1.2.3.4' } };
  const m2 = await runCase(mainModule.onRequest, '/api/user/login', 'POST', noCf);
  const a2 = await runCase(apiModule.onRequest, '/v1/models', 'GET', noCf);
  check('missing cf-connecting-ip drops client-supplied X-Real-Client-IP and XFF on both Functions',
    m2.calls[0]?.headers.get('X-Real-Client-IP') === null && m2.calls[0]?.headers.get('X-Forwarded-For') === null &&
    a2.calls[0]?.headers.get('X-Real-Client-IP') === null && a2.calls[0]?.headers.get('X-Forwarded-For') === null);
}

// 5. Epay callback translation tests
function makeEpayParams(extra = {}) {
  return {
    pid: '1000',
    trade_no: '2026122400012345',
    out_trade_no: 'TUC-TEST-1001',
    type: 'alipay',
    name: 'TUC10',
    money: '10.0000',
    trade_status: 'TRADE_SUCCESS',
    sign_type: 'MD5',
    ...extra,
  };
}

customUpstreamHandler = async () => new Response('success', {
  status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' },
});
for (const cbType of ['alipay', 'usdc.ethereum', 'usdt.tron']) {
  const p = makeEpayParams({ type: cbType });
  p.sign = epusdtSign(p);
  const qs = new URLSearchParams(p).toString();
  const r = await runCase(apiModule.onRequest, `/api/user/epay/notify?${qs}`, 'GET');
  const upUrl = r.calls[0]?.url ? new URL(r.calls[0].url) : null;
  const upSign = upUrl?.searchParams.get('sign') || '';
  const rawForVerify = {};
  if (upUrl) for (const [k, v] of upUrl.searchParams) rawForVerify[k] = v;
  check(`callback GET translate OK for type=${cbType} (go-epay signature valid, fields preserved)`,
    r.status === 200 && r.body.trim() === 'success' && r.fetchCount === 1 &&
    upUrl?.pathname === '/api/user/epay/notify' &&
    upUrl.searchParams.get('money') === '10.0000' &&
    upUrl.searchParams.get('out_trade_no') === 'TUC-TEST-1001' &&
    upUrl.searchParams.get('type') === cbType &&
    upSign === goEpayExpectedSign(rawForVerify) &&
    upSign === p.sign &&
    r.calls[0].headers.get('X-Origin-Auth') === ORIGIN_SECRET &&
    upUrl.searchParams.get('sign_type') === 'MD5',
    `body=${r.body} upSignMatches=${upSign === goEpayExpectedSign(rawForVerify)}`);
  // Independent go-epay verify (excludes sign/sign_type)
  const verifyCopy = { ...rawForVerify };
  delete verifyCopy.sign;
  delete verifyCopy.sign_type;
  check(`go-epay independent MD5 verify passes for type=${cbType}`,
    createHash('md5').update(Object.keys(verifyCopy).sort().map((k) => `${k}=${verifyCopy[k]}`).join('&') + TEST_EPAY_KEY).digest('hex') === upSign);
}

{
  const p = makeEpayParams();
  p.sign = epusdtSign(p);
  const formBody = new URLSearchParams(p).toString();
  const r = await runCase(apiModule.onRequest, '/api/user/epay/notify', 'POST', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: formBody,
  });
  const upUrl = r.calls[0]?.url ? new URL(r.calls[0].url) : null;
  check('callback POST form-urlencoded translates and forwards via GET',
    r.status === 200 && r.body.trim() === 'success' && r.fetchCount === 1 &&
    r.calls[0].method === 'GET' && upUrl?.searchParams.get('money') === '10.0000');
}
customUpstreamHandler = null;

// Negative cases: all must return fail (or 405) with ZERO upstream fetch
{
  const p = makeEpayParams();
  p.sign = epusdtSign(p);
  const tampered = { ...p, money: '1000.0000' };
  const r = await runCase(apiModule.onRequest, `/api/user/epay/notify?${new URLSearchParams(tampered)}`);
  check('tampered money rejected without upstream fetch', r.body.trim() === 'fail' && r.fetchCount === 0);
}
{
  // Regression guard from live Epusdt test: a digest that wrongly includes sign_type must be rejected.
  const p = makeEpayParams();
  const withSignType = Object.entries(p).map(([k, v]) => `${k}=${v}`).sort().join('&');
  p.sign = nodeMd5(withSignType + TEST_EPAY_KEY);
  const r = await runCase(apiModule.onRequest, `/api/user/epay/notify?${new URLSearchParams(p)}`);
  check('digest wrongly including sign_type rejected (real Epusdt v2.1.10 excludes it)', r.body.trim() === 'fail' && r.fetchCount === 0);
}
{
  const r1 = await runCase(apiModule.onRequest, `/api/user/epay/notify?${new URLSearchParams({ ...makeEpayParams(), sign: '0'.repeat(32) })}`);
  check('forged random sign rejected without upstream fetch', r1.body.trim() === 'fail' && r1.fetchCount === 0);
  const pWrong = makeEpayParams({ pid: '1001' });
  pWrong.sign = epusdtSign(pWrong); // valid signature, wrong pid
  const r2 = await runCase(apiModule.onRequest, `/api/user/epay/notify?${new URLSearchParams(pWrong)}`);
  check('valid signature but wrong pid rejected without upstream fetch', r2.body.trim() === 'fail' && r2.fetchCount === 0);
}
{
  const p = makeEpayParams();
  p.sign = epusdtSign(p);
  const r = await runCase(apiModule.onRequest, `/api/user/epay/notify?${new URLSearchParams(p)}`, 'GET', { noEpayKey: true });
  check('missing EPAY_KEY fails closed without upstream fetch', r.body.trim() === 'fail' && r.fetchCount === 0);
}
{
  const rPut = await runCase(apiModule.onRequest, '/api/user/epay/notify', 'PUT');
  const rDel = await runCase(apiModule.onRequest, '/api/user/epay/notify', 'DELETE');
  check('PUT/DELETE on notify return 405 with zero upstream', rPut.status === 405 && rDel.status === 405 && rPut.fetchCount === 0 && rDel.fetchCount === 0);
}
{
  const p = makeEpayParams();
  p.sign = epusdtSign(p);
  const r = await runCase(apiModule.onRequest, `/api/user/epay/notify?${new URLSearchParams(p)}&money=20.0000`);
  check('duplicate query param (HPP) rejected with zero upstream', r.body.trim() === 'fail' && r.fetchCount === 0);
}
{
  const p = makeEpayParams({ name: 'A&B' });
  p.sign = epusdtSign(p);
  const qs = Object.entries(p).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  const r = await runCase(apiModule.onRequest, `/api/user/epay/notify?${qs}`);
  check('value containing "&" rejected (go-epay constraint) with zero upstream', r.body.trim() === 'fail' && r.fetchCount === 0);
}
{
  const r = await runCase(apiModule.onRequest, '/api/user/epay/notify');
  check('empty callback params return plain "fail" HTTP 200 without upstream', r.status === 200 && r.body === 'fail' && r.fetchCount === 0);
}

globalThis.fetch = originalFetch;
const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
