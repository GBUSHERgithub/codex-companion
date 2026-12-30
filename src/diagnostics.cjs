'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const REDACTED = '[REDACTED]';
const PRIVATE_KEY = /password|passwd|secret|token|totp|^otp$|authorization|cookie|credential|^env$|^args$|^argv$|encodedcommand/i;

class Diagnostics {
  constructor(directory, { maxBytes = 1024 * 1024, home = os.homedir() } = {}) {
    this.directory = directory;
    this.file = path.join(directory, 'Companion.log');
    this.maxBytes = maxBytes;
    this.home = home;
    this.secrets = new Set();
    this.recent = [];
    this.available = false;
  }
  protect(secret) {
    if (typeof secret === 'string' && secret.length) this.secrets.add(secret);
  }
  cleanText(input) {
    let text = String(input);
    // Redact before truncating: a secret crossing the output boundary must not leak a prefix.
    for (const secret of [...this.secrets].sort((a, b) => b.length - a.length)) text = text.split(secret).join(REDACTED);
    if (this.home) text = text.split(this.home).join('%USERPROFILE%');
    text = text.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, match => `${match.split(/\s/)[0]} ${REDACTED}`);
    text = text.replace(/(\b(?:Cookie|Set-Cookie|Authorization)\s*:\s*)[^\r\n]*/gi, `$1${REDACTED}`);
    text = text.replace(/((?:access_token|refresh_token|id_token|api[_-]?key|password|passwd|authorization|cookie|secret)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s<>,;]+)/gi, `$1${REDACTED}`);
    text = text.replace(/https?:\/\/[^\s<>"']+/gi, raw => {
      try {
        const url = new URL(raw);
        if (url.username || url.password) { url.username = REDACTED; url.password = ''; }
        for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, REDACTED);
        if (url.hash) url.hash = REDACTED;
        return url.href;
      } catch { return '[URL REDACTED]'; }
    });
    text = text.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, REDACTED);
    text = text.replace(/\bsk-[A-Za-z0-9_-]{12,}/g, REDACTED);
    text = text.replace(/_x000D__x000A_|_x000A_/g, '\n').replace(/_x000D_/g, '\r');
    return text.slice(0, 18000);
  }
  sanitize(value, depth = 0) {
    if (depth > 6) return '[depth limit]';
    if (typeof value === 'string') return this.cleanText(value);
    if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (value instanceof Error) return { name: value.name, code: this.cleanText(value.code || ''), message: this.cleanText(value.message) };
    if (Array.isArray(value)) return value.slice(0, 50).map(item => this.sanitize(item, depth + 1));
    if (typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 60).map(([key, item]) =>
      [key, PRIVATE_KEY.test(key) ? REDACTED : this.sanitize(item, depth + 1)]));
    return String(value);
  }
  write(event) {
    try {
      const line = JSON.stringify({ timestamp: new Date().toISOString(), ...this.sanitize(event) });
      this.recent.push(line); if (this.recent.length > 200) this.recent.shift();
      fs.mkdirSync(this.directory, { recursive: true });
      let bytes = 0; try { bytes = fs.statSync(this.file).size; } catch {}
      if (bytes + Buffer.byteLength(line) + 1 > this.maxBytes) {
        fs.rmSync(this.file + '.1', { force: true });
        if (bytes) fs.renameSync(this.file, this.file + '.1');
      }
      fs.appendFileSync(this.file, line + '\n', { mode: 0o600 });
      this.available = true;
    } catch { this.available = false; }
  }
  report(summary = {}) {
    let lines = this.recent;
    try {
      const fd = fs.openSync(this.file, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const buffer = Buffer.alloc(Math.min(size, 64 * 1024));
        fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
        const all = buffer.toString('utf8').trimEnd().split('\n');
        if (size > buffer.length) all.shift();
        lines = all.slice(-160);
      } finally { fs.closeSync(fd); }
    } catch {}
    return ['Codex Companion — диагностика', JSON.stringify(this.sanitize(summary)), ...lines.map(line => this.cleanText(line))].join('\n');
  }
}
module.exports = { Diagnostics };
