#!/usr/bin/env node
// Idempotent Epusdt unattended install + admin password change + 4-chain/7-token/8-wallet pool setup.
// Pure Node 22 ESM. Never prints secrets/tokens/passwords to stdout/stderr.
//
// Usage:
//   node scripts/setup-epusdt.mjs \
//     --base-url http://127.0.0.1:18000 \
//     --app-uri http://localhost:18000 \
//     --secrets-file /path/to/secrets.env
//
// secrets.env contains CHAINSCANNER_TOKEN / CHAINSCANNER_ADMIN_TOKEN (optional input)
// and receives EPUSDT_INIT_PASSWORD (during install), EPUSDT_ADMIN_PASSWORD, EPAY_PID, EPAY_SECRET.
import fs from 'node:fs';
import { parseArgs, readKeyValueFile, upsertEnvFile, randomPassword } from './lib/private-secrets.mjs';

const args = parseArgs();
const BASE_URL = String(args['base-url'] || process.env.EPUSDT_BASE_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '');
const APP_URI = args['app-uri'] || 'https://pay.alphacrisis.com';
const SECRETS_FILE = args['secrets-file'] || '';
const USERNAME = args.username || 'admin';
const ADMIN_PORT = Number(args['admin-port'] || 8000);
const RUNTIME_ROOT = args['runtime-root'] || '/app/runtime';

const TARGET_CHAINS = {
  binance: { display_name: 'BSC / BNB Chain (BEP20) · 手续费 BNB', min_confirmations: 3, scan_interval_sec: 5 },
  tron: { display_name: 'TRON (TRC20) · 手续费 TRX', min_confirmations: 19, scan_interval_sec: 5 },
  ethereum: { display_name: 'Ethereum 以太坊主网 (ERC20) · Gas 较高 · 手续费 ETH', min_confirmations: 12, scan_interval_sec: 10 },
  arbitrum: { display_name: 'Arbitrum One (ARB) · 手续费 ETH', min_confirmations: 3, scan_interval_sec: 5 },
};

const TARGET_TOKENS = [
  { network: 'binance', symbol: 'USDT', contract: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
  { network: 'binance', symbol: 'USDC', contract: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },
  { network: 'tron', symbol: 'USDT', contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6 },
  { network: 'ethereum', symbol: 'USDT', contract: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
  { network: 'ethereum', symbol: 'USDC', contract: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
  { network: 'arbitrum', symbol: 'USDT', contract: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 },
  { network: 'arbitrum', symbol: 'USDC', contract: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
];

const EVM_1 = '0xab0fb9763748b8ce3e686e6a0d6c5b85a9f67933';
const EVM_2 = '0x2c4b86d9c6dbb4e7c1fbbffb8baa23736e243a8e';
const TRON_1 = 'TFwUSFob5eCCof2YfsV4b7ASTpGv7wNv8k';
const TRON_2 = 'TFNPCDpHkeMsvJp6bDtBCfHtrJ5gUr129o';

const TARGET_WALLETS = [
  { network: 'binance', address: EVM_1, remark: '主理人 EVM 钱包 1（BSC 池）' },
  { network: 'binance', address: EVM_2, remark: '主理人 EVM 钱包 2（BSC 池）' },
  { network: 'ethereum', address: EVM_1, remark: '主理人 EVM 钱包 1（ETH 池）' },
  { network: 'ethereum', address: EVM_2, remark: '主理人 EVM 钱包 2（ETH 池）' },
  { network: 'arbitrum', address: EVM_1, remark: '主理人 EVM 钱包 1（ARB 池）' },
  { network: 'arbitrum', address: EVM_2, remark: '主理人 EVM 钱包 2（ARB 池）' },
  { network: 'tron', address: TRON_1, remark: '主理人 TRON 钱包 1' },
  { network: 'tron', address: TRON_2, remark: '主理人 TRON 钱包 2' },
];

const walletWhiteSet = new Set(TARGET_WALLETS.map((w) => `${w.network}:${w.address.toLowerCase()}`));

let token = '';

async function rawReq(method, path, body, withAuth = false, timeoutMs = 20000) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (withAuth && token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

async function adminApi(method, path, body, label = `${method} ${path}`) {
  const r = await rawReq(method, path, body, true);
  if (r.status !== 200 || r.json?.status_code !== 200) {
    throw new Error(`${label} failed: HTTP ${r.status} status_code=${r.json?.status_code} msg=${r.json?.message || r.text.slice(0, 160)}`);
  }
  return r.json.data;
}

async function loginAdmin(password) {
  const r = await rawReq('POST', '/admin/api/v1/auth/login', { username: USERNAME, password });
  if (r.status === 200 && r.json?.status_code === 200 && r.json?.data?.token) {
    token = r.json.data.token;
    return true;
  }
  return false;
}

function saveSecrets(updates, removeKeys = []) {
  if (!SECRETS_FILE) return;
  upsertEnvFile(SECRETS_FILE, updates, { removeKeys });
}

function normalizeRows(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.list)) return data.list;
  return [];
}

async function stepInstall() {
  // Check whether install API is still exposed (200 JSON defaults)
  let defaultsResp = null;
  try {
    defaultsResp = await rawReq('GET', '/api/install/defaults', undefined, false, 5000);
  } catch { /* service still booting or already installed */ }

  if (defaultsResp && defaultsResp.status === 200 && defaultsResp.json && defaultsResp.json.app_name !== undefined) {
    console.log('[setup-epusdt] Install wizard detected; submitting unattended /api/install...');
    const r = await rawReq('POST', '/api/install', {
      app_name: 'epusdt',
      app_uri: APP_URI,
      http_bind_addr: '0.0.0.0',
      http_bind_port: ADMIN_PORT,
      runtime_root_path: RUNTIME_ROOT,
      log_save_path: `${RUNTIME_ROOT}/logs`,
      order_expiration_time: 30,
      order_notice_max_retry: 10,
    }, false, 60000);
    if (r.status !== 200 || !r.json?.init_password) {
      throw new Error(`POST /api/install failed: HTTP ${r.status} body=${r.text.slice(0, 200)}`);
    }
    saveSecrets({ EPUSDT_INIT_PASSWORD: r.json.init_password }, ['EPUSDT_ADMIN_PASSWORD']);
    console.log('[setup-epusdt] /api/install accepted; waiting for hot cutover to formal service...');
    // Hot cutover window (~2-5s connection refused). Poll up to 60s.
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 1500));
      try {
        const probe = await rawReq('GET', '/', undefined, false, 5000);
        if (probe.status === 200) {
          console.log('[setup-epusdt] Formal service is live (GET / -> 200, non-redirect).');
          return r.json.init_password;
        }
      } catch { /* port rebinding */ }
    }
    throw new Error('Epusdt formal service did not return HTTP 200 within 60s after install');
  }

  // Already installed or skipping wizard: read init password from secrets.env / docker logs fallback handled by caller
  const sec = SECRETS_FILE ? readKeyValueFile(SECRETS_FILE, { optional: true }) : {};
  return sec.EPUSDT_INIT_PASSWORD || '';
}

async function stepAuth(initPassFromInstall) {
  const sec = SECRETS_FILE ? readKeyValueFile(SECRETS_FILE, { optional: true }) : {};
  const desiredAdminPass = args['admin-password'] || randomPassword(24);
  const candidates = [
    sec.EPUSDT_ADMIN_PASSWORD,
    args['existing-password'],
    initPassFromInstall,
    sec.EPUSDT_INIT_PASSWORD,
  ].filter(Boolean);

  for (const pw of candidates) {
    if (await loginAdmin(pw)) {
      // Determine if this is still an initial password or already the desired one.
      if (sec.EPUSDT_ADMIN_PASSWORD && pw === sec.EPUSDT_ADMIN_PASSWORD && (!args['admin-password'] || args['admin-password'] === pw)) {
        return pw;
      }
      // Attempt password change to desiredAdminPass (or args admin-password)
      const targetPass = args['admin-password'] || (sec.EPUSDT_ADMIN_PASSWORD && pw === sec.EPUSDT_ADMIN_PASSWORD ? sec.EPUSDT_ADMIN_PASSWORD : desiredAdminPass);
      if (pw !== targetPass) {
        await adminApi('POST', '/admin/api/v1/auth/password', { old_password: pw, new_password: targetPass }, 'change admin password');
        if (!(await loginAdmin(targetPass))) throw new Error('Re-login with new admin password failed');
        saveSecrets({ EPUSDT_ADMIN_PASSWORD: targetPass }, ['EPUSDT_INIT_PASSWORD']);
        console.log('[setup-epusdt] Admin password changed and verified via fresh login.');
      } else {
        saveSecrets({ EPUSDT_ADMIN_PASSWORD: targetPass }, ['EPUSDT_INIT_PASSWORD']);
      }
      return targetPass;
    }
  }
  throw new Error('Admin login failed with all known candidate passwords');
}

async function main() {
  // Wait until HTTP endpoint responds at all
  const startDeadline = Date.now() + 60000;
  while (Date.now() < startDeadline) {
    try {
      const r = await rawReq('GET', '/api/install/defaults', undefined, false, 4000);
      if (r.status) break;
    } catch { /* not listening yet */ }
    try {
      const r2 = await rawReq('GET', '/', undefined, false, 4000);
      if (r2.status) break;
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 2000));
  }

  const initPass = await stepInstall();
  await stepAuth(initPass);
  console.log('[setup-epusdt] Admin JWT login OK.');

  // API keys: default pid=1000 and secret_key
  const keys = normalizeRows(await adminApi('GET', '/admin/api/v1/api-keys'));
  const defaultKey = keys.find((k) => String(k.pid) === '1000') || keys[0];
  if (!defaultKey) throw new Error('No default API key found in Epusdt');
  const secretData = await adminApi('GET', `/admin/api/v1/api-keys/${defaultKey.id}/secret`);
  const epaySecret = secretData?.secret_key;
  if (!epaySecret) throw new Error('GetApiKeySecret returned empty secret_key');
  saveSecrets({ EPAY_PID: String(defaultKey.pid), EPAY_SECRET: epaySecret });
  console.log(`[setup-epusdt] Merchant pid=${defaultKey.pid} secret persisted to private secrets file.`);

  // Settings
  const items = [
    { group: 'system', key: 'system.amount_precision', value: '4', type: 'int' },
    { group: 'system', key: 'system.strict_payment_verification', value: 'true', type: 'bool' },
    { group: 'epay', key: 'epay.default_token', value: '', type: 'string' },
    { group: 'epay', key: 'epay.default_network', value: '', type: 'string' },
    { group: 'epay', key: 'epay.default_currency', value: 'usd', type: 'string' },
    { group: 'rate', key: 'rate.mode', value: 'fixed', type: 'string' },
    { group: 'rate', key: 'rate.forced_rate_list', value: '{"usd":{"usdt":1,"usdc":1}}', type: 'json' },
    { group: 'okpay', key: 'okpay.enabled', value: 'false', type: 'bool' },
    { group: 'xlayer', key: 'xlayer.enabled', value: 'false', type: 'bool' },
    { group: 'brand', key: 'brand.site_title', value: '算力小铺 USDT / USDC 收银台', type: 'string' },
    { group: 'brand', key: 'brand.cashier_name', value: '算力小铺在线充值', type: 'string' },
    { group: 'brand', key: 'brand.withdrawal_reminder_enabled', value: 'true', type: 'bool' },
    { group: 'brand', key: 'brand.payment_reminder_title', value: '请务必核对网络与精确金额', type: 'string' },
    { group: 'brand', key: 'brand.payment_reminder_body', value: '请使用所选网络的对应币种转账 {amount}（含小数尾数），跨链/转错币无法自动找回。ERC20 请确认链上手续费充足。', type: 'string' },
  ];
  const settingsData = await adminApi('PUT', '/admin/api/v1/settings', { items }, 'PUT settings');
  const results = Array.isArray(settingsData) ? settingsData : (settingsData?.items || []);
  const bad = results.filter((it) => it.ok === false);
  if (bad.length || (Array.isArray(settingsData) && settingsData.length !== items.length)) {
    throw new Error(`Some settings failed: ${JSON.stringify(bad.map((b) => ({ key: b.key, error: b.error || b.message })))}`);
  }
  console.log(`[setup-epusdt] Settings applied and verified (${results.length}/${items.length} ok).`);

  // Chains: enable 4, disable all others (incl. X Layer if present)
  const chains = normalizeRows(await adminApi('GET', '/admin/api/v1/chains'));
  const seenNets = new Set(chains.map((c) => String(c.network).toLowerCase()));
  for (const [net, cfg] of Object.entries(TARGET_CHAINS)) {
    await adminApi('PATCH', `/admin/api/v1/chains/${net}`, { enabled: true, ...cfg }, `enable chain ${net}`);
    seenNets.delete(net);
  }
  for (const net of seenNets) {
    await adminApi('PATCH', `/admin/api/v1/chains/${net}`, { enabled: false }, `disable chain ${net}`);
  }
  console.log(`[setup-epusdt] Chains configured: 4 enabled, ${seenNets.size} disabled.`);

  // Chain tokens: verify 7 target rows (contracts/decimals), force enabled=true & min_amount=0; disable rest
  let tokens = normalizeRows(await adminApi('GET', '/admin/api/v1/chain-tokens'));
  const byKey = new Map(tokens.map((t) => [`${String(t.network).toLowerCase()}:${String(t.symbol).toUpperCase()}`, t]));
  for (const target of TARGET_TOKENS) {
    const k = `${target.network}:${target.symbol}`;
    let row = byKey.get(k);
    if (!row) {
      await adminApi('POST', '/admin/api/v1/chain-tokens', {
        network: target.network, symbol: target.symbol, contract_address: target.contract, decimals: target.decimals, enabled: true, min_amount: 0,
      }, `create token ${k}`);
      tokens = normalizeRows(await adminApi('GET', '/admin/api/v1/chain-tokens'));
      row = tokens.find((t) => `${String(t.network).toLowerCase()}:${String(t.symbol).toUpperCase()}` === k);
    }
    const isEvm = target.network !== 'tron';
    const actualContract = String(row.contract_address || '');
    const contractOk = isEvm ? actualContract.toLowerCase() === target.contract.toLowerCase() : actualContract === target.contract;
    if (!contractOk) {
      await adminApi('PATCH', `/admin/api/v1/chain-tokens/${row.id}`, { contract_address: target.contract }, `fix contract ${k}`);
    }
    if (Number(row.decimals) !== target.decimals) {
      await adminApi('PATCH', `/admin/api/v1/chain-tokens/${row.id}`, { decimals: target.decimals }, `fix decimals ${k}`);
    }
    await adminApi('PATCH', `/admin/api/v1/chain-tokens/${row.id}`, { enabled: true, min_amount: 0 }, `enable token ${k}`);
    byKey.set(k, row);
  }
  const targetIds = new Set();
  for (const target of TARGET_TOKENS) {
    const row = byKey.get(`${target.network}:${target.symbol}`);
    targetIds.add(row.id);
  }
  let disabledCount = 0;
  for (const t of tokens) {
    if (!targetIds.has(t.id)) {
      if (t.enabled !== false) {
        await adminApi('PATCH', `/admin/api/v1/chain-tokens/${t.id}`, { enabled: false }, `disable token ${t.network}/${t.symbol}`);
        disabledCount++;
      }
    }
  }
  console.log(`[setup-epusdt] 7 target chain_tokens verified/enabled with min_amount=0; ${disabledCount} other tokens disabled.`);

  // Wallet pool: 8 rows (idempotent create or re-enable, disable non-whitelist)
  for (const w of TARGET_WALLETS) {
    const list = normalizeRows(await adminApi('GET', `/admin/api/v1/wallets?network=${w.network}`));
    const found = list.find((row) => String(row.address).toLowerCase() === w.address.toLowerCase());
    if (found) {
      if (Number(found.status) !== 1) {
        await adminApi('POST', `/admin/api/v1/wallets/${found.id}/status`, { status: 1 }, `enable wallet ${w.network}`);
      }
    } else {
      await adminApi('POST', '/admin/api/v1/wallets', { network: w.network, address: w.address, remark: w.remark }, `add wallet ${w.network}`);
    }
  }
  for (const net of Object.keys(TARGET_CHAINS)) {
    const list = normalizeRows(await adminApi('GET', `/admin/api/v1/wallets?network=${net}`));
    for (const row of list) {
      const key = `${String(row.network).toLowerCase()}:${String(row.address).toLowerCase()}`;
      if (Number(row.status) === 1 && !walletWhiteSet.has(key)) {
        await adminApi('POST', `/admin/api/v1/wallets/${row.id}/status`, { status: 2 }, `disable stray wallet ${net}`);
      }
    }
  }
  // Final verification of 8 enabled wallets and settings values
  const finalWallets = normalizeRows(await adminApi('GET', '/admin/api/v1/wallets'));
  const enabledWallets = finalWallets.filter((w) => Number(w.status) === 1);
  const settingsRows = await adminApi('GET', '/admin/api/v1/settings');
  const sMap = new Map((Array.isArray(settingsRows) ? settingsRows : []).map((s) => [s.key, s.value]));
  const finalTokens = normalizeRows(await adminApi('GET', '/admin/api/v1/chain-tokens')).filter((t) => t.enabled);
  const finalChains = normalizeRows(await adminApi('GET', '/admin/api/v1/chains')).filter((c) => c.enabled);

  const checks = {
    enabledChains: finalChains.map((c) => c.network).sort(),
    enabledTokens: finalTokens.length,
    enabledWallets: enabledWallets.length,
    minAmountsAllZero: finalTokens.every((t) => Number(t.min_amount) === 0),
    defaultToken: sMap.get('epay.default_token'),
    defaultNetwork: sMap.get('epay.default_network'),
    defaultCurrency: sMap.get('epay.default_currency'),
  };
  if (checks.enabledWallets !== 8 || checks.enabledTokens !== 7 || !checks.minAmountsAllZero ||
      checks.defaultToken !== '' || checks.defaultNetwork !== '' || checks.defaultCurrency !== 'usd' ||
      JSON.stringify(checks.enabledChains) !== JSON.stringify(['arbitrum', 'binance', 'ethereum', 'tron'])) {
    throw new Error(`Final verification failed: ${JSON.stringify(checks)}`);
  }
  console.log(`[setup-epusdt] VERIFIED OK: ${JSON.stringify(checks)}`);
}

main().catch((err) => {
  console.error(`[setup-epusdt] FAILED: ${err?.message || err}`);
  process.exit(1);
});
