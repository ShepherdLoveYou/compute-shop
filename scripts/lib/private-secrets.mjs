// Safe helpers for reading/writing local private credential files.
// Never logs secret values. Zero external dependencies (Node 22 ESM).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function parseKeyValueLines(text) {
  const out = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    let v = line.slice(idx + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

export function readKeyValueFile(filePath, { optional = false } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    if (optional) return {};
    throw new Error(`Credential file not found: ${filePath}`);
  }
  return parseKeyValueLines(fs.readFileSync(filePath, 'utf8'));
}

export function readOriginSecretLine2(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const val = (lines[1] || '').trim();
  if (!/^[0-9a-fA-F]{32,128}$/.test(val)) {
    throw new Error(`ORIGIN-SECRET file line 2 is not a hex secret: ${filePath}`);
  }
  return val;
}

export function upsertEnvFile(filePath, updates, { removeKeys = [] } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  let lines = [];
  if (fs.existsSync(filePath)) {
    lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '');
  }
  const removeSet = new Set(removeKeys);
  const remaining = new Set(Object.keys(updates));
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) { out.push(line); continue; }
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const key = trimmed.slice(0, eq).trim();
      if (removeSet.has(key)) continue;
      if (Object.prototype.hasOwnProperty.call(updates, key)) {
        out.push(`${key}=${updates[key]}`);
        remaining.delete(key);
        continue;
      }
    }
    out.push(line);
  }
  for (const k of remaining) out.push(`${k}=${updates[k]}`);
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, out.join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
  fs.chmodSync(filePath, 0o600);
}

export function writePrivateJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
  fs.chmodSync(filePath, 0o600);
}

export function randomHex(bytes = 24) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function randomPassword(length = 24) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(length);
  let s = '';
  for (let i = 0; i < length; i++) s += alphabet[bytes[i] % alphabet.length];
  return s;
}

export function parseArgs(argv = process.argv.slice(2)) {
  const flags = new Set([
    'enable-turnstile', 'disable-turnstile', 'skip-smtp', 'help', 'verbose',
  ]);
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 2) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const key = arg.slice(2);
      if (flags.has(key)) {
        out[key] = true;
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        out[key] = argv[++i];
      } else {
        out[key] = true;
      }
    }
  }
  return out;
}
