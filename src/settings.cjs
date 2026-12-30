'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_SERVER, serverProfile } = require('./server-profile.cjs');
const { AWG_PROXY } = require('./awg-engine.cjs');
const { normalizeLocalProxy } = require('./local-proxy.cjs');
const { DEFAULT_ROUTES, normalizeBrowserRoutes } = require('./browser-routes.cjs');

const DEFAULTS = Object.freeze({
  tileOrder:'codex,vscode,pac,vpn,room,telemost,audio', hiddenTiles:'audio', openCiscoWindow:false,
  autoConnect: false, launchAtLogin: false, theme: 'light',
  rememberPassword: false, desktopPath: '', cliPath: '', connectionMode: 'local', localProxy: Object.freeze({ protocol: 'http', port: 10808 }), browserRoutes: DEFAULT_ROUTES, server: DEFAULT_SERVER
});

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
        if (key === 'connectionMode') { if (['vps','local','awg'].includes(data[key])) this.values[key] = data[key]; continue; }
        if (key === 'localProxy') { if (data[key] !== undefined) try { this.values[key] = normalizeLocalProxy(data[key]); } catch {} continue; }
        if (key === 'browserRoutes') { if(data[key] !== undefined) try { this.values[key]=normalizeBrowserRoutes(data[key]); } catch {} continue; }
        if (key === 'server') { if (data.server !== undefined) this.values.server = serverProfile(data.server); continue; }
        if (typeof data[key] === typeof DEFAULTS[key]) this.values[key] = data[key];
      }
      if (typeof data.encryptedPassword === 'string') this.secret = data.encryptedPassword;
    } catch (error) {
      this.values = { ...DEFAULTS }; this.secret = null;
      if (error.code !== 'ENOENT') this.loadError = 'Не удалось прочитать настройки. Укажи пароль заново.';
    }
  }
  public() { return { ...this.values, server: { ...this.values.server }, externalLocalProxy: { ...this.values.localProxy }, localProxy: { ...(this.values.connectionMode==='awg' ? AWG_PROXY : this.values.localProxy) }, browserRoutes: normalizeBrowserRoutes(this.values.browserRoutes) }; }
  hasPassword() { return Boolean(this.secret); }
  save(patch = {}) {
    const next = { ...this.values };
    for (const key of Object.keys(DEFAULTS)) {
      if (key === 'theme') { if (['light', 'dark'].includes(patch.theme)) next.theme = patch.theme; continue; }
      if (key === 'connectionMode') { if (key in patch) { if (!['vps','local','awg'].includes(patch[key])) throw new Error('Неизвестный режим подключения.'); next[key]=patch[key]; } continue; }
      if (key === 'localProxy') { if (key in patch) next[key]=normalizeLocalProxy(patch[key]); continue; }
      if (key === 'browserRoutes') { if(key in patch) next[key]=normalizeBrowserRoutes(patch[key]); continue; }
      if (key === 'server') {
        if (key in patch) {
          const profile = serverProfile(patch.server);
          for (const field of ['host', 'port', 'username', 'hostKey']) if (profile[field] !== this.values.server[field]) throw new Error('Смену сервера нужно подтвердить в мастере настройки.');
          next.server = profile;
        }
        continue;
      }
      if (key in patch && typeof patch[key] === typeof DEFAULTS[key]) next[key] = patch[key];
    }
    this.write(next, this.secret);
    this.values = next;
  }
  replaceServer(profile) {
    // One atomic write keeps the previous encrypted password from ever following a new host.
    const next = { ...this.values, server: serverProfile({ ...profile, prepared: false }), rememberPassword: false, autoConnect: false };
    this.write(next, null);
    this.values = next; this.secret = null;
  }
  remember(password) {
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
  forget() {
    this.write({ ...this.values, rememberPassword: false, autoConnect: false }, null);
    this.secret = null;
    this.values.rememberPassword = false;
    this.values.autoConnect = false;
  }
  write(values, secret) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ ...values, encryptedPassword: secret }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
module.exports = { SettingsStore, DEFAULTS };
