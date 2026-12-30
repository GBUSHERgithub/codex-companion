'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { parseTotp, validateTotpConfig } = require('./totp.cjs');

const DEFAULTS = Object.freeze({ server: '', username: '', group: '', cliPath: '', connectBeforeCodex: false });
function failure(code, message) { return Object.assign(new Error(message), { code }); }
function invalid() { return failure('CISCO_INVALID_SETTINGS', 'Проверьте логин, пароль и настройки Cisco.'); }
function storageError() { return failure('CISCO_STORAGE_ERROR', 'Не удалось сохранить защищённые настройки Cisco. Предыдущие данные сохранены.'); }

function validateCiscoAddress(input) {
  const bad = () => failure('CISCO_INVALID_ADDRESS', 'Укажите адрес Cisco: имя сервера, IP или HTTPS-адрес, при необходимости с профилем.');
  if (typeof input !== 'string' || !input || input.length > 2048 || /[\s\\\x00-\x1f\x7f?#]/u.test(input)) throw bad();
  if (input.includes('://') && !/^https:\/\//i.test(input)) throw bad();
  const source = net.isIP(input) === 6 ? `[${input}]` : input;
  let url;
  try { url = new URL(/^https:\/\//i.test(source) ? source : `https://${source}`); } catch { throw bad(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || (url.port && (Number(url.port) < 1 || Number(url.port) > 65535))) throw bad();
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!net.isIP(host) && (host.length > 253 || !host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)))) throw bad();
  if (!/^\/[a-z0-9._~%/-]*$/i.test(url.pathname)) throw bad();
  try { if (/[\s\\\x00-\x1f\x7f"'`$;&|<>]/u.test(decodeURIComponent(url.pathname))) throw bad(); } catch { throw bad(); }
  return `${url.host.toLowerCase()}${url.pathname === '/' ? '' : url.pathname}`;
}

function cleanText(value, maximum, required = false) {
  if (typeof value !== 'string' || value.length > maximum || /[\r\n\0]/.test(value) || (required && !value.trim())) throw invalid();
  return value;
}

function validateCliPath(input) {
  const value = cleanText(input, 2048).trim();
  if (!value) return '';
  const normalized = path.win32.normalize(value);
  if (!/^[a-z]:[\\/]/i.test(value) || /[\x00-\x1f\x7f<>"|?*]/.test(value) || value.slice(2).includes(':') ||
      !path.win32.isAbsolute(normalized) || path.win32.basename(normalized).toLowerCase() !== 'vpncli.exe') throw invalid();
  return normalized;
}

function validatedProfile(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid();
  if (typeof data.connectBeforeCodex !== 'boolean') throw invalid();
  return { server: validateCiscoAddress(data.server), username: cleanText(data.username, 256, true).trim(),
    group: cleanText(data.group, 256), cliPath: validateCliPath(data.cliPath), connectBeforeCodex: data.connectBeforeCodex,
    password: cleanText(data.password, 8192, true), totp: validateTotpConfig(data.totp) };
}

class CiscoStore {
  constructor(directory, crypto) {
    this.file = path.join(directory, 'cisco-settings.json');
    this.crypto = crypto; this.profile = null; this.loadError = null;
    try {
      if (fs.statSync(this.file).size > 128 * 1024) throw invalid();
      const envelope = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (envelope.schemaVersion !== 1 || typeof envelope.encryptedProfile !== 'string' ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(envelope.encryptedProfile) ||
          !envelope.encryptedProfile || !crypto.isEncryptionAvailable()) throw invalid();
      const plaintext = crypto.decryptString(Buffer.from(envelope.encryptedProfile, 'base64'));
      if (typeof plaintext !== 'string' || plaintext.length > 32 * 1024) throw invalid();
      this.profile = validatedProfile(JSON.parse(plaintext));
    } catch (error) {
      if (error.code !== 'ENOENT') this.loadError = 'Не удалось прочитать защищённые настройки Cisco. Введите их заново.';
    }
  }

  public() {
    const profile = this.profile || DEFAULTS;
    return { server: profile.server, username: profile.username, group: profile.group, cliPath: profile.cliPath,
      connectBeforeCodex: profile.connectBeforeCodex, configured: Boolean(this.profile),
      hasPassword: Boolean(this.profile?.password), hasTotp: Boolean(this.profile?.totp) };
  }

  reveal() { return this.profile ? { ...this.profile, totp: { ...this.profile.totp } } : null; }

  save(payload = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalid();
    const previous = this.profile || DEFAULTS;
    const server = validateCiscoAddress(payload.server ?? previous.server);
    const username = cleanText(payload.username ?? previous.username, 256, true).trim();
    const sameIdentity = Boolean(this.profile && server === previous.server && username === previous.username);
    const password = cleanText(payload.password ?? '', 8192);
    const input = payload.totpInput ?? '';
    if (typeof input !== 'string' || input.length > 8192 || input.includes('\0')) throw invalid();
    const totpInput = input.trim();
    if (!sameIdentity && (!password || !totpInput)) throw failure('CISCO_CREDENTIALS_REQUIRED', 'Для другого сервера или логина введите пароль и секрет TOTP заново.');
    const next = validatedProfile({ server, username,
      group: payload.group ?? previous.group, cliPath: payload.cliPath ?? previous.cliPath,
      connectBeforeCodex: payload.connectBeforeCodex ?? previous.connectBeforeCodex,
      password: password || previous.password, totp: totpInput ? parseTotp(totpInput) : previous.totp });
    this.write(next);
    this.profile = next; this.loadError = null;
    return this.public();
  }

  forget() {
    try { fs.unlinkSync(this.file); } catch (error) { if (error.code !== 'ENOENT') throw storageError(); }
    this.profile = null; this.loadError = null;
    return this.public();
  }

  write(profile) {
    let temporary, handle;
    try {
      if (!this.crypto.isEncryptionAvailable()) throw invalid();
      const encrypted = this.crypto.encryptString(JSON.stringify(profile));
      if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw invalid();
      const envelope = JSON.stringify({ schemaVersion: 1, encryptedProfile: encrypted.toString('base64') });
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      temporary = `${this.file}.${randomUUID()}.tmp`;
      handle = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(handle, envelope, 'utf8'); fs.fsyncSync(handle);
      fs.closeSync(handle); handle = undefined;
      fs.renameSync(temporary, this.file); temporary = undefined;
    } catch { throw storageError(); }
    finally {
      if (handle !== undefined) { try { fs.closeSync(handle); } catch {} }
      if (temporary) { try { fs.unlinkSync(temporary); } catch {} }
    }
  }
}

module.exports = { CiscoStore, validateCiscoAddress, DEFAULTS };
