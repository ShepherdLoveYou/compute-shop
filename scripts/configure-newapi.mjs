#!/usr/bin/env node
// Idempotent New API initialization + Option + Codex channel configuration script.
// Pure Node 22 built-ins. Never prints secrets/passwords to stdout/stderr.
//
// Examples:
//   node scripts/configure-newapi.mjs \
//     --base-url http://127.0.0.1:18081 \
//     --credentials-file /secure/newapi-root.json \
//     --oauth-key-file /secure/oauth-key.json --channel-status 2 \
//     --pay-address http://127.0.0.1:18000/payments/epay/v1/order/create-transaction \
//     --callback-address http://localhost:18099 --server-address http://localhost:18081 \
//     --epay-secrets-file /secure/epusdt-secrets.env \
//     --email-verification false --disable-turnstile
//
//   # Production cutover (Turnstile enabled last):
//   node scripts/configure-newapi.mjs --base-url http://127.0.0.1:8081 \
//     --credentials-file /root/private-migration/newapi-root.json \
//     --oauth-key-file /root/private-migration/oauth-key.json --channel-status 1 \
//     --epay-secrets-file /opt/epusdt/secrets.env \
//     --turnstile-file /path/to/TURNSTILE.txt \
//     --mail-bridge-file /path/to/MAIL-BRIDGE-SECRET.txt \
//     --enable-turnstile
import fs from 'node:fs';
import {
  parseArgs, readKeyValueFile, randomPassword, writePrivateJson,
} from './lib/private-secrets.mjs';

const CODEX_MODELS = [
  'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
  'gpt-6-sol', 'gpt-6-luna', 'gpt-6-astra',
  'gpt-6.1-sol', 'gpt-6.1-terra',
  'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra',
  'codex-auto-review',
];
const MODELS_CSV = CODEX_MODELS.join(',');
const DEFAULT_MODEL_RATIOS = {
  'gpt-5.6-sol': 2.5, 'gpt-5.6-terra': 1.25, 'gpt-5.6-luna': 0.5,
  'gpt-6-sol': 2.5, 'gpt-6-luna': 1.25, 'gpt-6-astra': 1.0,
  'gpt-6.1-sol': 2.5, 'gpt-6.1-terra': 1.25,
  'gpt-6.2-sol': 2.5, 'gpt-6.2-astra': 1.0,
  'gpt-6.3-astra': 1.0,
  'codex-auto-review': 0.5,
};
const PAY_METHODS_PLAN_A = JSON.stringify([
  { name: 'USDT / USDC 在线充值（先选链再扫码）', type: 'alipay', icon: 'LuCoins', min_topup: '10' },
]);

const args = parseArgs();
if (args.help) {
  console.log('See header comments of configure-newapi.mjs for flags.');
  process.exit(0);
}

const BASE_URL = String(args['base-url'] || process.env.NEWAPI_BASE_URL || 'http://127.0.0.1:8081').replace(/\/+$/, '');
const USERNAME = String(args.username || process.env.NEWAPI_ADMIN_USER || 'admin');
if (USERNAME.length > 12) throw new Error('New API root username must be <= 12 characters');

let password = args.password || process.env.NEWAPI_ADMIN_PASSWORD || '';
const credFile = args['credentials-file'] || '';
if (!password && credFile && fs.existsSync(credFile)) {
  const prev = JSON.parse(fs.readFileSync(credFile, 'utf8'));
  if (prev.username === USERNAME) password = prev.password || '';
}
if (!password) password = randomPassword(24);

let token = '';

async function api(method, path, body, useToken = true, extraQuery = '') {
  const headers = {};
  if (useToken && token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE_URL}${path}${extraQuery}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text };
}

async function assertSuccess(method, path, body, label = `${method} ${path}`) {
  const r = await api(method, path, body);
  if (r.status !== 200 || r.json?.success !== true) {
    throw new Error(`${label} failed: HTTP ${r.status} message=${r.json?.message || r.text.slice(0, 200)}`);
  }
  return r.json?.data;
}

async function putOption(key, value) {
  const r = await api('PUT', '/api/option/', { key, value: String(value) });
  if (r.status !== 200 || r.json?.success !== true) {
    const msg = r.json?.message || r.text.slice(0, 200);
    // Tolerate unknown optional options only when explicitly non-critical
    throw new Error(`PUT option ${key} failed: HTTP ${r.status} ${msg}`);
  }
}

async function main() {
  // 1. Health & setup
  let statusOk = false;
  for (let i = 0; i < 30; i++) {
    try {
      const st = await api('GET', '/api/status', undefined, false);
      if (st.status === 200 && st.json?.success === true) { statusOk = true; break; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!statusOk) throw new Error(`New API not healthy at ${BASE_URL}/api/status`);

  const setupInfo = await api('GET', '/api/setup', undefined, false);
  const isSetup = setupInfo.json?.data?.status === true || setupInfo.json?.data?.root_init === true;
  if (!isSetup) {
    await assertSuccess('POST', '/api/setup', {
      username: USERNAME,
      password,
      confirmPassword: password,
      SelfUseModeEnabled: false,
      DemoSiteEnabled: false,
    }, 'POST /api/setup');
    console.log('[configure-newapi] Initial root setup completed.');
  } else {
    console.log('[configure-newapi] System already initialized; skipping /api/setup.');
  }

  // 2. Login to obtain 15-min internal JWT access_token
  const login = await api('POST', '/api/user/login', { username: USERNAME, password }, false);
  if (login.status !== 200 || login.json?.success !== true || !login.json?.data?.access_token) {
    throw new Error(`Admin login failed at ${BASE_URL}: HTTP ${login.status} message=${login.json?.message || 'unknown'}`);
  }
  token = login.json.data.access_token;

  if (credFile) {
    writePrivateJson(credFile, {
      username: USERNAME,
      password,
      email: args['admin-email'] || 'a1959833639@gmail.com',
      admin_url: args['admin-url'] || 'https://cs-admin.alphacrisis.com/login',
      site_url: args['server-address'] || 'https://compute-shop.pages.dev',
      base_url: BASE_URL,
      created_at: new Date().toISOString(),
      note: 'New API root credentials (private). Backend also protected by Cloudflare Access on cs-admin.',
    });
  }

  // 3. Core Option table (§2.3.F)
  const serverAddress = args['server-address'] || 'https://compute-shop.pages.dev';
  const options = {
    SystemName: args['system-name'] || '算力小铺',
    ServerAddress: serverAddress,
    SelfUseModeEnabled: 'false',
    QuotaPerUnit: '500000',
    Price: '1',
    MinTopUp: args['min-topup'] || '10',
    USDExchangeRate: '1',
    DisplayInCurrencyEnabled: 'true',
    'general_setting.quota_display_type': 'USD',
    GroupRatio: JSON.stringify({ default: 1, vip: 1, svip: 1 }),
    TopupGroupRatio: JSON.stringify({ default: 1, vip: 1, svip: 1 }),
    UserUsableGroups: JSON.stringify({ default: '默认分组' }),
    QuotaForNewUser: '0',
    QuotaForInviter: '0',
    QuotaForInvitee: '0',
    RegisterEnabled: 'true',
    PasswordRegisterEnabled: 'true',
    PasswordLoginEnabled: 'true',
    EmailDomainRestrictionEnabled: 'false',
    'payment_setting.epay_sign_type': 'MD5',
  };
  if (args['callback-address']) options.CustomCallbackAddress = args['callback-address'];
  if (args['enable-turnstile']) options.TurnstileCheckEnabled = 'false'; // force off until final step
  else if (args['disable-turnstile']) options.TurnstileCheckEnabled = 'false';
  if (args['email-verification']) options.EmailVerificationEnabled = String(args['email-verification']);
  else options.EmailVerificationEnabled = 'true';

  for (const [k, v] of Object.entries(options)) await putOption(k, v);
  console.log(`[configure-newapi] Core options written: ${Object.keys(options).length}`);

  // 4. Payment options (if Epay secret available)
  let epayKey = args['epay-key'] || '';
  if (!epayKey && args['epay-secrets-file']) {
    epayKey = readKeyValueFile(args['epay-secrets-file']).EPAY_SECRET || '';
  }
  if (epayKey) {
    const payAddress = args['pay-address'] || 'https://pay.alphacrisis.com/payments/epay/v1/order/create-transaction';
    const callbackAddress = args['callback-address'] || 'https://csapi2.pages.dev';
    await putOption('PayAddress', payAddress);
    await putOption('CustomCallbackAddress', callbackAddress);
    await putOption('EpayId', args['epay-id'] || '1000');
    await putOption('EpayKey', epayKey);
    await putOption('PayMethods', PAY_METHODS_PLAN_A);
    await assertSuccess('POST', '/api/option/payment_compliance', { confirmed: true }, 'payment_compliance');
    const topupInfo = await api('GET', '/api/user/topup/info');
    const methods = topupInfo.json?.data?.pay_methods || [];
    if (topupInfo.json?.success !== true || methods.length !== 1 || methods[0].type !== 'alipay' || methods[0].icon !== 'LuCoins') {
      throw new Error(`topup/info pay_methods verification failed: ${JSON.stringify(methods)}`);
    }
    console.log('[configure-newapi] Epay options + payment_compliance verified (1 unified Plan A method).');
  } else {
    console.log('[configure-newapi] No Epay secret provided; skipped PayAddress/EpayKey configuration.');
  }

  // 5. Model ratios (read-merge-PUT) and ModelPrice exclusion check
  const curOpts = await api('GET', '/api/option/');
  const optArr = Array.isArray(curOpts.json?.data) ? curOpts.json.data : [];
  const getOptJson = (key) => {
    const row = optArr.find((o) => o.key === key);
    if (!row || !row.value) return {};
    try { return JSON.parse(row.value); } catch { return {}; }
  };
  const mergedRatio = { ...getOptJson('ModelRatio'), ...DEFAULT_MODEL_RATIOS };
  await putOption('ModelRatio', JSON.stringify(mergedRatio));
  const curComp = getOptJson('CompletionRatio');
  const mergedComp = { ...curComp };
  for (const m of CODEX_MODELS) {
    if (!Number.isFinite(Number(mergedComp[m])) || Number(mergedComp[m]) <= 0) mergedComp[m] = 2;
  }
  await putOption('CompletionRatio', JSON.stringify(mergedComp));
  console.log('[configure-newapi] ModelRatio/CompletionRatio merged for 12 Codex whitelist models.');

  // 6. Codex channel (type=57) — status controlled (default disabled=2 to avoid OAuth rotation conflict)
  let oauthJsonStr = '';
  if (args['oauth-key-file']) {
    const raw = fs.readFileSync(args['oauth-key-file'], 'utf8').trim();
    const obj = JSON.parse(raw);
    if (!obj.access_token || !obj.account_id) throw new Error('OAuth key JSON missing access_token or account_id');
    oauthJsonStr = JSON.stringify(obj);
  }
  const channelStatus = Number(args['channel-status'] ?? 2);
  if (![1, 2].includes(channelStatus)) throw new Error('--channel-status must be 1 or 2');
  const channelName = args['channel-name'] || 'ChatGPT-Codex-Pool';
  let channelId = null;

  const listRes = await api('GET', '/api/channel/?p=1&page_size=100');
  const listData = listRes.json?.data;
  const channels = Array.isArray(listData) ? listData : (listData?.items || []);
  const existing = channels.find((c) => c.name === channelName && Number(c.type) === 57)
    || channels.find((c) => Number(c.type) === 57);

  if (existing) {
    channelId = existing.id;
    if (oauthJsonStr || args['update-models']) {
      const body = {
        id: channelId,
        type: 57,
        name: channelName,
        models: MODELS_CSV,
        group: 'default',
        base_url: args['channel-base-url'] || existing.base_url || 'https://chatgpt.com',
        priority: Number(existing.priority ?? 10),
        weight: Number(existing.weight ?? 1),
        auto_ban: existing.auto_ban ?? 0,
      };
      if (oauthJsonStr) body.key = oauthJsonStr;
      await assertSuccess('PUT', '/api/channel/', body, 'PUT /api/channel/');
    }
    await assertSuccess('POST', `/api/channel/${channelId}/status`, { status: channelStatus }, 'channel status');
  } else {
    if (!oauthJsonStr) throw new Error('No existing Codex channel and --oauth-key-file not provided');
    const created = await assertSuccess('POST', '/api/channel/', {
      mode: 'single',
      channel: {
        type: 57,
        name: channelName,
        key: oauthJsonStr,
        models: MODELS_CSV,
        group: 'default',
        base_url: args['channel-base-url'] || 'https://chatgpt.com',
        status: 2,
        priority: 10,
        weight: 1,
        auto_ban: 0,
      },
    }, 'POST /api/channel/');
    channelId = created?.id;
    if (!channelId) {
      const again = await api('GET', '/api/channel/?p=1&page_size=100');
      const d = again.json?.data;
      const arr = Array.isArray(d) ? d : (d?.items || []);
      channelId = arr.find((c) => c.name === channelName)?.id;
    }
    if (!channelId) throw new Error('Could not determine created Codex channel ID');
    await assertSuccess('POST', `/api/channel/${channelId}/status`, { status: channelStatus }, 'channel status');
  }

  const chatToResponsesPolicy = JSON.stringify({
    enabled: true,
    all_channels: false,
    channel_ids: [channelId],
    channel_types: [57],
    model_patterns: ['^gpt-5\\..*$', '^gpt-6.*$', '^codex-auto-review$'],
  });
  await putOption('global.chat_completions_to_responses_policy', chatToResponsesPolicy);
  console.log(`[configure-newapi] Codex channel id=${channelId} status=${channelStatus} models=${CODEX_MODELS.length} and chat->responses policy configured.`);

  // 7. SMTP settings (plain localhost so Go smtp.PlainAuth works inside netns bridge)
  if (!args['skip-smtp'] && (args['smtp-account'] || args['mail-bridge-file'])) {
    const mailFile = args['mail-bridge-file'] ? readKeyValueFile(args['mail-bridge-file']) : {};
    const smtpAccount = args['smtp-account'] || mailFile.BRIDGE_SMTP_USER || '';
    const smtpToken = args['smtp-pass'] || mailFile.BRIDGE_SMTP_PASS || '';
    if (!smtpAccount || !smtpToken) throw new Error('SMTP account/token missing');
    const smtpOpts = {
      EmailProvider: 'smtp',
      SMTPServer: args['smtp-server'] || 'localhost',
      SMTPPort: String(args['smtp-port'] || '1025'),
      SMTPFrom: args['smtp-from'] || 'verify@alphacrisis.com',
      SMTPAccount: smtpAccount,
      SMTPToken: smtpToken,
      SMTPSSLEnabled: 'false',
      SMTPStartTLSEnabled: 'false',
      SMTPInsecureSkipVerify: 'false',
      SMTPForceAuthLogin: 'false',
    };
    for (const [k, v] of Object.entries(smtpOpts)) await putOption(k, v);
    console.log('[configure-newapi] SMTP options written (localhost PLAIN, non-SSL).');
  }

  // 8. Turnstile keys, then TurnstileCheckEnabled=true strictly LAST
  let turnstileSite = args['turnstile-site-key'] || '';
  let turnstileSecret = args['turnstile-secret-key'] || '';
  if (args['turnstile-file']) {
    const tf = readKeyValueFile(args['turnstile-file']);
    turnstileSite = turnstileSite || tf.SITEKEY || '';
    turnstileSecret = turnstileSecret || tf.SECRET || '';
  }
  if (turnstileSite) await putOption('TurnstileSiteKey', turnstileSite);
  if (turnstileSecret) await putOption('TurnstileSecretKey', turnstileSecret);
  if (args['enable-turnstile']) {
    if (!turnstileSite || !turnstileSecret) throw new Error('--enable-turnstile requires Turnstile sitekey & secret');
    await putOption('TurnstileCheckEnabled', 'true');
  }

  // Best-effort set admin email on root profile if explicitly requested
  if (args['admin-email'] && args['set-admin-email']) {
    try {
      const self = await api('GET', '/api/user/self');
      const u = self.json?.data || {};
      await api('PUT', '/api/user/self', {
        username: u.username || USERNAME,
        display_name: u.display_name || 'Root',
        email: args['admin-email'],
      });
    } catch { /* non-fatal */ }
  }

  console.log(`[configure-newapi] DONE. Summary: { baseUrl: ${BASE_URL}, channelId: ${channelId}, channelStatus: ${channelStatus}, turnstile: ${args['enable-turnstile'] ? true : 'unchanged/off'}, epayConfigured: ${Boolean(epayKey)} }`);
}

main().catch((err) => {
  console.error(`[configure-newapi] FAILED: ${err?.message || err}`);
  process.exit(1);
});
