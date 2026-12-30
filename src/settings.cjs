'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { serverProfile } = require('./server-profile.cjs');

const DEFAULTS = Object.freeze({
  showWidget: true, autoConnect: false, autoDiscord: false, launchAtLogin: false, theme: 'light',
  rememberPassword: true, desktopPath: '', cliPath: '', widgetDisplays: Object.freeze({}), server: null
});

function cleanDisplays(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = {};
  for (const [id, entry] of Object.entries(value).slice(-32)) {
    if (!/^-?\d{1,20}$/.test(id) || !entry || !Number.isFinite(entry.verticalPosition) || typeof entry.pinned !== 'boolean') continue;
    result[id] = { verticalPosition: Math.max(0, Math.min(1, entry.verticalPosition)), pinned: entry.pinned };
  }
  return result;
}

class SettingsStore {
  constructor(directory, crypto) {
    this.file = path.join(directory, 'settings.json');
    this.crypto = crypto;
    this.values = { ...DEFAULTS };
    this.secret = null;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const key of Object.keys(DEFAULTS)) {
        if (key === 'theme') { if (['light', 'dark'].includes(data.theme)) this.values.theme = data.theme; continue; }
        if (key === 'server') { if (data.server != null) this.values.server = serverProfile(data.server); continue; }
        if (key === 'widgetDisplays') { this.values[key] = cleanDisplays(data[key]); continue; }
        if (typeof data[key] === typeof DEFAULTS[key]) this.values[key] = data[key];
      }
      if (this.values.server && typeof data.encryptedPassword === 'string') this.secret = data.encryptedPassword;
    } catch (error) {
      this.values = { ...DEFAULTS }; this.secret = null;
      if (error.code !== 'ENOENT') this.loadError = 'Не удалось прочитать настройки. Укажи пароль заново.';
    }
  }
  public() { return { ...this.values, server: this.values.server && { ...this.values.server }, widgetDisplays: cleanDisplays(this.values.widgetDisplays) }; }
  hasPassword() { return Boolean(this.secret); }
  save(patch = {}) {
    const next = { ...this.values };
    for (const key of Object.keys(DEFAULTS)) {
      if (key === 'theme') { if (['light', 'dark'].includes(patch.theme)) next.theme = patch.theme; continue; }
      if (key === 'server') {
        if (key in patch) {
          const profile = serverProfile(patch.server);
          for (const field of ['host', 'port', 'username', 'hostKey']) if (profile[field] !== this.values.server?.[field]) throw new Error('Смену сервера нужно подтвердить в мастере настройки.');
          next.server = profile;
        }
        continue;
      }
      if (key === 'widgetDisplays') { if (key in patch) next[key] = cleanDisplays(patch[key]); continue; }
      if (key in patch && typeof patch[key] === typeof DEFAULTS[key]) next[key] = patch[key];
    }
    this.write(next, this.secret);
    this.values = next;
  }
  replaceServer(profile, keepCodexAuto = false) {
    // One atomic write keeps the previous encrypted password from ever following a new host.
    const next = { ...this.values, server: serverProfile({ ...profile, prepared: false }), rememberPassword: false, autoConnect: keepCodexAuto && this.values.autoConnect, autoDiscord: false };
    this.write(next, null);
    this.values = next; this.secret = null;
  }
  remember(password) {
    if (!this.values.server) throw new Error('Сначала настрой основной VPS.');
    if (!this.crypto.isEncryptionAvailable()) throw new Error('Защищённое хранение Windows недоступно. Пароль не сохранён.');
    const encrypted = this.crypto.encryptString(password).toString('base64');
    this.write({ ...this.values, rememberPassword: true }, encrypted);
    this.secret = encrypted;
    this.values.rememberPassword = true;
  }
  reveal() {
    if (!this.secret) return '';
    try { return this.crypto.decryptString(Buffer.from(this.secret, 'base64')); }
    catch { throw new Error('Windows не смогла расшифровать сохранённый пароль. Введи его заново.'); }
  }
  forget(keepCodexAuto = false) {
    const autoConnect = keepCodexAuto && this.values.autoConnect;
    this.write({ ...this.values, rememberPassword: false, autoConnect, autoDiscord: false }, null);
    this.secret = null;
    this.values.rememberPassword = false;
    this.values.autoConnect = autoConnect;
    this.values.autoDiscord = false;
  }
  write(values, secret) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ ...values, encryptedPassword: secret }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
module.exports = { SettingsStore, DEFAULTS };
