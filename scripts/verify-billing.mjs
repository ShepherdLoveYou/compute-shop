// Smoke test for compute-shop (main domain) + csapi2 (API domain) + OCI Sub2API (standard billing mode).
// Designed for production where Cloudflare Turnstile protects /auth/login and /auth/register:
// - Always runs black-box checks (no login needed, never creates test users).
// - Optional extended mode: pass TEST_API_KEY (a user key bound to openai-default) to verify
//   balance gating / models access on the API domain.
// Usage (Git Bash):
//   node scripts/verify-billing.mjs
//   TEST_API_KEY=sk-... node scripts/verify-billing.mjs
// Optional env: MAIN_BASE, API_BASE. Never hardcode secrets in this file.

const MAIN = (process.env.MAIN_BASE || 'https://compute-shop.pages.dev').replace(/\/$/, '');
const API = (process.env.API_BASE || 'https://csapi2.pages.dev').replace(/\/$/, '');
const TEST_API_KEY = process.env.TEST_API_KEY || '';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

async function req(base, method, path, token, body) {
  const headers = {};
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
  try { json = JSON.parse(text); } catch { /* non-JSON (HTML, etc.) */ }
  return { status: res.status, json, text, ct: res.headers.get('content-type') || '' };
}

try {
  // 1. Main domain serves the storefront landing page (not the upstream SPA).
  const home = await req(MAIN, 'GET', '/');
  check('main / serves 算力小铺 landing page', home.status === 200 && home.text.includes('算力小铺') && !home.text.includes('vendor-vue'));

  // 2. Friend guide docs are served at /docs and reference the API short domain.
  const docs = await req(MAIN, 'GET', '/docs');
  const docsHtml = docs.status === 200 ? docs.text : '';
  check('main /docs serves friend guide with csapi2 URL', docsHtml.includes('算力小铺') && docsHtml.includes('csapi2.pages.dev'));

  // 3. Sub2API user console is reachable via main domain proxy.
  const loginPage = await req(MAIN, 'GET', '/login');
  check('main /login proxies Sub2API SPA', loginPage.status === 200 && loginPage.text.includes('vendor-vue'));

  // 4. Public settings: billing mode on, manual top-up, Turnstile & email verification on.
  const ps = await req(MAIN, 'GET', '/api/v1/settings/public');
  const p = ps.json?.data || {};
  check('settings: registration & model plaza enabled', p.registration_enabled === true && p.model_plaza_enabled === true);
  check('settings: online payment & subscription disabled (manual top-up)', p.payment_enabled === false && p.subscription_enabled === false);
  check('settings: Turnstile anti-bot enabled', p.turnstile_enabled === true);
  check('settings: email verification enabled (email_verify_enabled)', p.email_verify_enabled === true);
  check('settings: password reset enabled (password_reset_enabled)', p.password_reset_enabled === true);

  // 5. Admin endpoints and console are NOT exposed publicly on either domain.
  const mainAdmin = await req(MAIN, 'GET', '/api/v1/admin/settings');
  const apiAdmin = await req(API, 'GET', '/api/v1/admin/settings');
  check('admin API blocked on main & API domains (404)', mainAdmin.status === 404 && apiAdmin.status === 404, `main=${mainAdmin.status} api=${apiAdmin.status}`);

  // 6. API domain only proxies inference endpoints, not user auth/admin console.
  const apiAuth = await req(API, 'POST', '/api/v1/auth/login', null, { email: 'x@y.z', password: 'x' });
  check('API domain does not proxy /api/v1/auth/login (404)', apiAuth.status === 404);

  // 7. Turnstile must reject credential-only login requests without a token.
  const botLogin = await req(MAIN, 'POST', '/api/v1/auth/login', null, { email: 'nobody@example.com', password: 'wrong-password' });
  check('login without Turnstile token rejected (anti-bot active)', botLogin.status === 400 && /TURNSTILE/i.test(botLogin.text));

  // 8. Unauthenticated model list on API domain is rejected upstream.
  const noKey = await req(API, 'GET', '/v1/models');
  check('API domain /v1/models without key -> 401', noKey.status === 401);

  // 9. Optional: check a real user key (0 balance should hit 403 INSUFFICIENT_BALANCE; funded key should get 200).
  if (TEST_API_KEY) {
    const models = await req(API, 'GET', '/v1/models', TEST_API_KEY);
    const okGate = models.status === 200 || (models.status === 403 && /INSUFFICIENT_BALANCE|balance/i.test(models.text));
    check('provided TEST_API_KEY behaves per balance state (200 funded / 403 INSUFFICIENT_BALANCE)', okGate, `status=${models.status}`);
  }
} catch (err) {
  check('unexpected error', false, String(err?.message || err));
}

const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
