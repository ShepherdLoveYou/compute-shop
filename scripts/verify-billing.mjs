// Billing smoke test for a Sub2API instance in standard (billing) mode.
// Usage (Git Bash):
//   ADMIN_EMAIL=... ADMIN_PASSWORD=... node scripts/verify-billing.mjs
// Optional: SUB2API_BASE=https://147-5-116-85.sslip.io
// Never hardcode credentials in this file.

const BASE = (process.env.SUB2API_BASE || 'https://147-5-116-85.sslip.io').replace(/\/$/, '');
const ADMIN_EMAIL = process.env.ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
  console.error('ADMIN_EMAIL / ADMIN_PASSWORD env vars are required');
  process.exit(2);
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

async function call(method, path, token, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text };
}

const ts = Date.now();
const email = `qa-billing-${ts}@test.local`;
const password = 'QaPass12345!';
let adminToken, userId, userToken, keyId, keyValue;

try {
  // 1. admin login
  const al = await call('POST', '/api/v1/auth/login', null, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
  adminToken = al.json?.data?.access_token;
  check('admin login', al.status === 200 && !!adminToken, `status=${al.status}`);

  // 2. public settings
  const ps = await call('GET', '/api/v1/settings/public');
  const p = ps.json?.data || {};
  check('registration_enabled=true', p.registration_enabled === true);
  check('model_plaza_enabled=true', p.model_plaza_enabled === true);
  check('payment_enabled=false', p.payment_enabled === false);
  check('subscription_enabled=false', p.subscription_enabled === false);

  // 3. self-register a new user
  const reg = await call('POST', '/api/v1/auth/register', null, { email, password });
  check('self-register new user', reg.status === 200, `status=${reg.status} ${reg.text.slice(0, 120)}`);

  // 4. user login
  const ul = await call('POST', '/api/v1/auth/login', null, { email, password });
  userToken = ul.json?.data?.access_token;
  check('new user login', ul.status === 200 && !!userToken, `status=${ul.status}`);

  // 5. find user id + initial balance via admin list
  const list = await call('GET', `/api/v1/admin/users?page=1&page_size=20&search=${encodeURIComponent(email)}`, adminToken);
  const item = (list.json?.data?.items || []).find((u) => u.email === email);
  userId = item?.id;
  check('new user initial balance is 0', !!item && Number(item.balance) === 0, `id=${userId} balance=${item?.balance}`);

  // 6. create a key bound to openai-default (group id 2)
  const ck = await call('POST', '/api/v1/keys', userToken, { name: 'qa-key', group_id: 2 });
  keyId = ck.json?.data?.id;
  keyValue = ck.json?.data?.key;
  check('create API key in openai-default group', ck.status === 200 && !!keyValue, `status=${ck.status} ${ck.text.slice(0, 120)}`);

  // 7. /v1/models with 0 balance (standard mode gates gateway endpoints on balance)
  const modelsPre = await call('GET', '/v1/models', keyValue);
  const preIsBalanceGate = modelsPre.status === 403 && /balance|余额|insufficient/i.test(modelsPre.text);
  check('0-balance /v1/models gated by billing', preIsBalanceGate, `status=${modelsPre.status} body=${modelsPre.text.slice(0, 120)}`);
  const model = 'gpt-5.5';

  // 8. chat completion with 0 balance must be rejected by billing
  const cc1 = await call('POST', '/v1/chat/completions', keyValue, { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 });
  const rejectedByBalance = cc1.status >= 400 && cc1.status < 500 && /balance|余额|quota|insufficient/i.test(cc1.text);
  check('0-balance request rejected (billing)', rejectedByBalance, `status=${cc1.status} body=${cc1.text.slice(0, 160)}`);

  // 9. admin tops up $5
  const bal = await call('POST', `/api/v1/admin/users/${userId}/balance`, adminToken, { balance: 5, operation: 'add', notes: 'qa billing test' });
  const after = bal.json?.data?.balance;
  check('admin add $5 balance', bal.status === 200 && Number(after) === 5, `status=${bal.status} balance=${after}`);

  // 10. after top-up: /v1/models works and the same chat request passes the balance gate
  const models = await fetch(BASE + '/v1/models', { headers: { Authorization: 'Bearer ' + keyValue } });
  const mj = await models.json().catch(() => null);
  const modelIds = (mj?.data || []).map((m) => m.id);
  check('GET /v1/models returns models after top-up', models.status === 200 && modelIds.length > 0, `status=${models.status} count=${modelIds.length}`);
  const cc2 = await call('POST', '/v1/chat/completions', keyValue, { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 });
  const stillBalanceError = cc2.status >= 400 && cc2.status < 500 && /balance|余额|insufficient/i.test(cc2.text);
  check('after top-up request is no longer blocked by balance', !stillBalanceError && (cc2.status >= 500 || cc2.status === 200), `status=${cc2.status} body=${cc2.text.slice(0, 140)}`);
} catch (err) {
  check('unexpected error', false, String(err && err.message ? err.message : err));
} finally {
  // cleanup: delete key then test user
  try {
    if (userToken && keyId) await call('DELETE', `/api/v1/keys/${keyId}`, userToken);
    if (adminToken && userId) {
      const del = await call('DELETE', `/api/v1/admin/users/${userId}`, adminToken);
      console.log(`cleanup: delete test user status=${del.status}`);
    }
  } catch { /* best effort */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
