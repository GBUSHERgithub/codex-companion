'use strict';

const { createHmac } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

function invalid() { return Object.assign(new Error('Проверьте секрет и параметры TOTP. Нужен Base32 или обычная ссылка otpauth://totp.'), { code: 'CISCO_INVALID_TOTP' }); }
function cancelled() { return Object.assign(new Error('Подключение Cisco отменено.'), { code: 'CISCO_CANCELLED' }); }

function decodeSecret(value) {
  if (typeof value !== 'string' || value.length > 4096) throw invalid();
  const cleaned = value.toUpperCase().replace(/[\s-]/gu, '');
  if (!/^[A-Z2-7]+={0,6}$/.test(cleaned)) throw invalid();
  const secret = cleaned.replace(/=+$/, '');
  if (![0, 2, 4, 5, 7].includes(secret.length % 8)) throw invalid();
  if (secret !== cleaned && cleaned.length % 8 !== 0) throw invalid();
  let buffer = 0, bits = 0;
  const bytes = [], alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  for (const char of secret) {
    buffer = (buffer << 5) | alphabet.indexOf(char); bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((buffer >>> bits) & 255); buffer &= (1 << bits) - 1; }
  }
  // Unused trailing bits must be zero: reject ambiguous/noncanonical Base32.
  if (!bytes.length || buffer !== 0) throw invalid();
  return { secret, bytes: Buffer.from(bytes) };
}

function validateTotpConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw invalid();
  const { secret } = decodeSecret(config.secret);
  const algorithm = typeof config.algorithm === 'string' ? config.algorithm.toLowerCase() : '';
  if (!['sha1', 'sha256', 'sha512'].includes(algorithm) ||
      !Number.isInteger(config.digits) || config.digits < 6 || config.digits > 8 ||
      !Number.isInteger(config.period) || config.period < 15 || config.period > 300) throw invalid();
  const label = config.label ?? null;
  if (label !== null && (typeof label !== 'string' || label.length > 1024 || /[\x00-\x1f\x7f]/.test(label))) throw invalid();
  return { secret, digits: config.digits, period: config.period, algorithm, label };
}

function parseTotp(input) {
  if (typeof input !== 'string' || input.length > 8192 || !input.trim()) throw invalid();
  const text = input.trim();
  if (!/^otpauth:/i.test(text)) return validateTotpConfig({ secret: text, digits: 6, period: 30, algorithm: 'sha1' });
  let uri;
  try { uri = new URL(text); } catch { throw invalid(); }
  if (uri.protocol !== 'otpauth:' || uri.hostname.toLowerCase() !== 'totp' || uri.username || uri.password || uri.port || uri.hash) throw invalid();
  const fields = new Map();
  for (const [key, value] of uri.searchParams) {
    const normalized = key.toLowerCase();
    if (fields.has(normalized)) throw invalid();
    fields.set(normalized, value);
  }
  const digits = fields.get('digits') ?? '6', period = fields.get('period') ?? '30';
  if (!/^\d+$/.test(digits) || !/^\d+$/.test(period)) throw invalid();
  let label;
  try { label = decodeURIComponent(uri.pathname.replace(/^\/+/, '')) || null; } catch { throw invalid(); }
  return validateTotpConfig({ secret: fields.get('secret'), digits: Number(digits), period: Number(period),
    algorithm: fields.get('algorithm') ?? 'sha1', label });
}

function checkedTime(nowMs) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw invalid();
  return nowMs;
}

function totpCode(config, nowMs = Date.now()) {
  const value = validateTotpConfig(config);
  const counter = BigInt(Math.floor(checkedTime(nowMs) / 1000 / value.period));
  const message = Buffer.alloc(8); message.writeBigUInt64BE(counter);
  const digest = createHmac(value.algorithm, decodeSecret(value.secret).bytes).update(message).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % (10 ** value.digits)).padStart(value.digits, '0');
}

function abortableSleep(ms, signal, sleep) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = error => {
      if (settled) return; settled = true;
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve();
    };
    const abort = () => finish(cancelled());
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    Promise.resolve().then(() => sleep(ms, { signal })).then(() => finish(), error => finish(signal?.aborted ? cancelled() : invalid()));
  });
}

async function freshTotp(config, { signal, now = Date.now, sleep = (ms, options) => delay(ms, undefined, options) } = {}) {
  if (signal?.aborted) throw cancelled();
  const value = validateTotpConfig(config);
  for (;;) {
    if (signal?.aborted) throw cancelled();
    const time = checkedTime(now());
    const remaining = value.period - Math.floor(time / 1000) % value.period;
    if (remaining > 4) return totpCode(value, time);
    // Keep one second after the boundary so a just-expired code is never entered.
    await abortableSleep((remaining + 1) * 1000 - time % 1000, signal, sleep);
  }
}

module.exports = { parseTotp, validateTotpConfig, totpCode, freshTotp };
