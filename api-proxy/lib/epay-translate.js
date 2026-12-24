// api-proxy/lib/epay-translate.js
// Epusdt <-> go-epay (New API) EPay protocol compatibility translation (pure functions, unit-testable).

/**
 * Compute lowercase MD5 hex digest of a UTF-8 string in pure JS (RFC 1321).
 * @param {string} input
 * @returns {string}
 */
export function md5Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const totalLen = (((bytes.length + 8) >> 6) + 1) << 6;
  const buf = new Uint8Array(totalLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(totalLen - 8, bitLen >>> 0, true);
  dv.setUint32(totalLen - 4, Math.floor(bitLen / 4294967296), true);

  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let off = 0; off < totalLen; off += 64) {
    const M = new Uint32Array(16);
    for (let j = 0; j < 16; j++) M[j] = dv.getUint32(off + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      B = (B + ((F << s[i]) | (F >>> (32 - s[i])))) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16), ov = new DataView(out.buffer);
  ov.setUint32(0, a0, true); ov.setUint32(4, b0, true);
  ov.setUint32(8, c0, true); ov.setUint32(12, d0, true);
  return Array.from(out, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Constant-time comparison of two hex strings (case-insensitive).
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = a.toLowerCase(), y = b.toLowerCase();
  if (x.length === 0 || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

/**
 * Epusdt v2.1.10 callback digest rule: skips sign, signature, sign_type and empty/null values;
 * sorts "k=v" strings. Verified against Epusdt source and live wire callbacks:
 * BuildEPayResultParams calls sign.Get(notifyData) BEFORE populating SignType (zero value ""),
 * and MapToParams skips signature + empty values, so sign_type=MD5 is appended to the query AFTER signing.
 * @param {Record<string, unknown>} params
 * @returns {string}
 */
export function buildEpusdtCanonical(params) {
  const parts = [];
  for (const [k, v] of Object.entries(params)) {
    if (k === 'sign' || k === 'signature' || k === 'sign_type' || v === '' || v == null) continue;
    parts.push(`${k}=${v}`);
  }
  parts.sort();
  return parts.join('&');
}

/**
 * Verify an Epusdt v2.1.10 callback signature (sign_type excluded from MD5 digest).
 * @param {Record<string, unknown>} params
 * @param {string} secret
 * @returns {boolean}
 */
export function verifyEpusdtCallback(params, secret) {
  if (!secret || typeof params?.sign !== 'string') return false;
  return safeEqualHex(md5Hex(buildEpusdtCanonical(params) + secret), params.sign);
}

/**
 * go-epay rule: drop sign, sign_type and empty values, sort by key, reject values containing '&'.
 * @param {Record<string, unknown>} params
 * @param {string} secret
 * @returns {Record<string, string> | null}
 */
export function buildGoEpaySignedParams(params, secret) {
  if (!secret) return null;
  const filtered = {};
  for (const [k, v] of Object.entries(params)) {
    if (k === 'sign' || k === 'sign_type' || v === '' || v == null) continue;
    filtered[k] = String(v);
  }
  const keys = Object.keys(filtered).sort();
  const pairs = [];
  for (const k of keys) {
    if (filtered[k].includes('&')) return null;
    pairs.push(`${k}=${filtered[k]}`);
  }
  return { ...filtered, sign: md5Hex(pairs.join('&') + secret), sign_type: 'MD5' };
}
