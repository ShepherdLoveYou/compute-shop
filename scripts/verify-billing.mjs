// New API black-box production smoke test for compute-shop + csapi2 + OCI origin lock.
// Default mode performs read-only black-box checks (no user registration, no dirty writes).
// Optional: TEST_API_KEY=sk-... (models list) and RUN_INFERENCE=1 (real /v1/responses + /v1/chat/completions).
// Usage (Git Bash):
//   node scripts/verify-billing.mjs
//   TEST_API_KEY=sk-... RUN_INFERENCE=1 node scripts/verify-billing.mjs
// Optional env: MAIN_BASE, API_BASE, ORIGIN_CHECK_URL, TEST_MODEL. Never hardcode secrets.

const MAIN = (process.env.MAIN_BASE || 'https://compute-shop.pages.dev').replace(/\/$/, '');
const API = (process.env.API_BASE || 'https://csapi2.pages.dev').replace(/\/$/, '');
const ORIGIN_CHECK = (process.env.ORIGIN_CHECK_URL || 'https://147-5-116-85.sslip.io').replace(/\/$/, '');
const TEST_API_KEY = process.env.TEST_API_KEY || '';
const RUN_INFERENCE = process.env.RUN_INFERENCE === '1';
const TEST_MODEL = process.env.TEST_MODEL || 'gpt-6.1-sol';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

async function req(base, method, path, token, body, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(base + path, {
    method,
    headers,
    redirect: 'manual',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text, ct: res.headers.get('content-type') || '' };
}

try {
  // 1. Main domain proxies New API SPA + API
  const home = await req(MAIN, 'GET', '/');
  check('main / returns 200 HTML (New API SPA)', home.status === 200 && home.ct.includes('text/html'), `status=${home.status} ct=${home.ct}`);

  const ps = await req(MAIN, 'GET', '/api/status');
  const s = ps.json?.data || ps.json || {};
  check('main /api/status success & system_name=算力小铺',
    ps.status === 200 && ps.json?.success === true && s.system_name === '算力小铺',
    `status=${ps.status} system_name=${s.system_name}`);
  check('status: USD display, price=1, Turnstile enabled',
    s.quota_display_type === 'USD' && Number(s.price) === 1 && s.turnstile_check === true,
    `display=${s.quota_display_type} price=${s.price} turnstile=${s.turnstile_check}`);

  // 2. Setup endpoints blocked on main domain
  const s1 = await req(MAIN, 'GET', '/setup');
  const s2 = await req(MAIN, 'POST', '/api/setup', null, { username: 'x', password: '12345678', confirmPassword: '12345678' });
  check('main /setup and /api/setup blocked (404)', s1.status === 404 && s2.status === 404, `setup=${s1.status} api/setup=${s2.status}`);

  // 3. Admin option endpoint requires auth
  const opts = await req(MAIN, 'GET', '/api/option/');
  check('main /api/option/ unauthenticated -> 401 (or success!=true)', opts.status === 401 || opts.json?.success === false, `status=${opts.status}`);

  // 4. Turnstile protects login without token
  const botLogin = await req(MAIN, 'POST', '/api/user/login', null, { username: 'nobody', password: 'wrong-password-xyz' });
  check('login without Turnstile rejected (success!==true and Turnstile mentioned)',
    botLogin.json?.success !== true && /turnstile/i.test(botLogin.text),
    `status=${botLogin.status} msg=${String(botLogin.json?.message || '').slice(0, 60)}`);

  // 5. API domain: /v1/models requires key; non-whitelist paths 404; callback fail-closed
  const noKey = await req(API, 'GET', '/v1/models');
  check('csapi2 /v1/models without key -> 401', noKey.status === 401, `status=${noKey.status}`);

  const aLogin = await req(API, 'POST', '/api/user/login', null, { username: 'x', password: 'y' });
  const aHealth = await req(API, 'GET', '/health');
  const aCodex = await req(API, 'GET', '/backend-api/codex/responses');
  const aStatus = await req(API, 'GET', '/api/status');
  check('csapi2 non-whitelist paths all 404',
    aLogin.status === 404 && aHealth.status === 404 && aCodex.status === 404 && aStatus.status === 404,
    `login=${aLogin.status} health=${aHealth.status} codex=${aCodex.status} status=${aStatus.status}`);

  const notifyGet = await req(API, 'GET', '/api/user/epay/notify');
  const notifyPost = await req(API, 'POST', '/api/user/epay/notify', null, undefined, { 'Content-Type': 'application/x-www-form-urlencoded' });
  const notifySub = await req(API, 'GET', '/api/user/epay/notify/sub');
  check('csapi2 epay notify returns plain fail when unsigned; subpath 404',
    notifyGet.status === 200 && notifyGet.text.trim() === 'fail' &&
    notifyPost.status === 200 && notifyPost.text.trim() === 'fail' &&
    notifySub.status === 404,
    `get=${notifyGet.status}:${notifyGet.text.trim()} post=${notifyPost.status} sub=${notifySub.status}`);

  // 6. Origin Caddy lock checks (direct origin without X-Origin-Auth must be 403 except exact /api/status)
  if (ORIGIN_CHECK) {
    const oRoot = await req(ORIGIN_CHECK, 'GET', '/');
    const oModels = await req(ORIGIN_CHECK, 'GET', '/v1/models');
    const oWrong = await req(ORIGIN_CHECK, 'GET', '/v1/models', null, undefined, { 'X-Origin-Auth': 'wrong' });
    const oHealth = await req(ORIGIN_CHECK, 'GET', '/api/status');
    const oHealthSub = await req(ORIGIN_CHECK, 'GET', '/api/status/anything');
    check('origin lock: unauthenticated / and /v1/models and wrong secret -> 403',
      oRoot.status === 403 && oModels.status === 403 && oWrong.status === 403,
      `/=${oRoot.status} /v1/models=${oModels.status} wrong=${oWrong.status}`);
    check('origin lock: /api/status 200 while /api/status/anything 403',
      oHealth.status === 200 && oHealthSub.status === 403,
      `status=${oHealth.status} sub=${oHealthSub.status}`);
  }

  // 7. Optional real API key checks
  if (TEST_API_KEY) {
    const models = await req(API, 'GET', '/v1/models', TEST_API_KEY);
    const ids = (models.json?.data || []).map((m) => m.id);
    const forbidden = ids.filter((id) => id.startsWith('gpt-image-') || ['gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex-spark'].includes(id));
    check('TEST_API_KEY /v1/models 200, contains expected models, no forbidden models',
      models.status === 200 && ids.includes('gpt-6.1-sol') && forbidden.length === 0,
      `status=${models.status} count=${ids.length} forbidden=${forbidden.join(',')}`);

    if (RUN_INFERENCE) {
      // Codex upstream requires stream:true and input list; parse SSE streams for both endpoints.
      async function ssePost(pathname, body) {
        const res = await fetch(API + pathname, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TEST_API_KEY },
          body: JSON.stringify({ ...body, stream: true }),
        });
        return { status: res.status, text: await res.text() };
      }
      const r1 = await ssePost('/v1/responses', {
        model: TEST_MODEL,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Reply with exactly: OK' }] }],
        store: false,
      });
      let r1Text = '', r1Usage = 0;
      for (const line of r1.text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim();
        if (d === '[DONE]') continue;
        try {
          const ev = JSON.parse(d);
          if (ev.type === 'response.output_text.delta') r1Text += ev.delta || '';
          if (ev.type === 'response.completed') r1Usage = ev.response?.usage?.total_tokens || 0;
        } catch { /* ignore */ }
      }
      check('inference POST /v1/responses returns 200 with output & usage',
        r1.status === 200 && r1Text.trim().length > 0 && r1Usage > 0, `status=${r1.status} out=${r1Text.trim().slice(0, 20)} tokens=${r1Usage}`);

      const r2 = await ssePost('/v1/chat/completions', {
        model: TEST_MODEL, messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
        stream_options: { include_usage: true },
      });
      let r2Text = '', r2Usage = 0;
      for (const line of r2.text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim();
        if (d === '[DONE]') continue;
        try {
          const ev = JSON.parse(d);
          r2Text += ev.choices?.[0]?.delta?.content || '';
          if (ev.usage?.total_tokens) r2Usage = ev.usage.total_tokens;
        } catch { /* ignore */ }
      }
      check('inference POST /v1/chat/completions (via Responses policy) returns real tokens',
        r2.status === 200 && r2Text.trim().length > 0 && r2Usage > 0,
        `status=${r2.status} out=${r2Text.trim().slice(0, 20)} tokens=${r2Usage}`);

      const bad = await req(API, 'POST', '/v1/chat/completions', TEST_API_KEY, {
        model: 'gpt-image-1', messages: [{ role: 'user', content: 'hi' }],
      });
      check('non-whitelist model gpt-image-1 rejected (4xx or error)', bad.status >= 400 || bad.json?.error !== undefined, `status=${bad.status}`);
    }
  }
} catch (err) {
  check('unexpected error', false, String(err?.message || err));
}

const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
