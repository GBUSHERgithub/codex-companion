'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { serverProfile } = require('./server-profile.cjs');

const EMPTY = { enabled: false, server: null, encryptedPassword: null };
const invalid = () => new Error('Проверь настройки отдельного VPS для Codex.');
const identity = ({ host, port, username, hostKey }) => JSON.stringify([host, port, username, hostKey]);

class CodexProfileStore {
  constructor(directory, crypto) {
    this.file = path.join(directory, 'codex-server.json');
    this.crypto = crypto;
    this.data = { ...EMPTY };
    this.loadError = null;
    try {
      if (fs.statSync(this.file).size > 128 * 1024) throw invalid();
      const { enabled, server, encryptedPassword } = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (typeof enabled !== 'boolean' || (server === null && (enabled || encryptedPassword !== null))) throw invalid();
      if (encryptedPassword !== null && (typeof encryptedPassword !== 'string' || !encryptedPassword ||
          Buffer.from(encryptedPassword, 'base64').toString('base64') !== encryptedPassword)) throw invalid();
      this.data = { enabled, server: server === null ? null : serverProfile(server), encryptedPassword };
    } catch (error) {
      if (error.code === 'ENOENT') return;
      // Only an explicit user choice may switch Codex back to the shared route.
      this.data = { ...EMPTY, enabled: true };
      this.loadError = 'Не удалось прочитать настройки VPS для Codex. Настрой его заново или выбери общий VPS.';
    }
  }
  public() {
    const { enabled, server, encryptedPassword } = this.data;
    return { enabled, server: server && { ...server }, rememberPassword: Boolean(encryptedPassword), hasPassword: Boolean(encryptedPassword) };
  }
  configure(profile) {
    const server = serverProfile({ ...profile, prepared: false });
    return this.#write({ enabled: true, server, encryptedPassword: null });
  }
  setEnabled(enabled) {
    if (typeof enabled !== 'boolean' || (enabled && !this.data.server)) throw invalid();
    return this.#write({ ...this.data, enabled });
  }
  setPrepared() {
    if (!this.data.server) throw invalid();
    return this.#write({ ...this.data, server: { ...this.data.server, prepared: true } });
  }
  remember(password) {
    if (!this.data.server) throw invalid();
    if (typeof password !== 'string' || !password || password.length > 4096) throw new Error('Проверь пароль VPS для Codex.');
    let encryptedPassword;
    try {
      if (!this.crypto.isEncryptionAvailable()) throw invalid();
      const encrypted = this.crypto.encryptString(JSON.stringify({ server: identity(this.data.server), password }));
      if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw invalid();
      encryptedPassword = encrypted.toString('base64');
    } catch { throw new Error('Windows не смогла защитить пароль VPS для Codex. Пароль не сохранён.'); }
    return this.#write({ ...this.data, encryptedPassword });
  }
  reveal() {
    if (this.loadError) throw new Error(this.loadError);
    if (!this.data.encryptedPassword) return '';
    try {
      const encrypted = Buffer.from(this.data.encryptedPassword, 'base64');
      const { server, password } = JSON.parse(this.crypto.decryptString(encrypted));
      if (server !== identity(this.data.server) || typeof password !== 'string' || !password || password.length > 4096) throw invalid();
      return password;
    } catch { throw new Error('Не удалось прочитать пароль для этого VPS Codex. Введи его заново.'); }
  }
  forget() {
    if (this.loadError) throw new Error(this.loadError);
    return this.#write({ ...this.data, encryptedPassword: null });
  }
  #write(next) {
    const temp = this.file + '.' + randomUUID() + '.tmp';
    let fd;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(next, null, 2));
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      fs.renameSync(temp, this.file);
    } catch {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      try { fs.unlinkSync(temp); } catch {}
      throw new Error('Не удалось сохранить настройки VPS для Codex. Предыдущие настройки сохранены.');
    }
    this.data = next;
    this.loadError = null;
    return this.public();
  }
}

module.exports = { CodexProfileStore };
