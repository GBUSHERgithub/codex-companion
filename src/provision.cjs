'use strict';

const { Client } = require('ssh2');
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');

// Static command and stdin script only: profile/password values never enter shell code.
const COMMAND = `PATH=/usr/sbin:/usr/bin:/sbin:/bin; export PATH; if [ "$(id -u)" = 0 ]; then exec /usr/bin/timeout --signal=TERM --kill-after=10s 165s /bin/bash -s; elif command -v sudo >/dev/null 2>&1 && sudo -n true </dev/null 2>/dev/null; then exec sudo -n /usr/bin/timeout --signal=TERM --kill-after=10s 165s /bin/bash -s; else printf '%s\\n' 'CODEX_COMPANION_PROVISION_V1 {"event":"error","code":"RIGHTS_REQUIRED"}'; exit 20; fi`;
const PREFIX = 'CODEX_COMPANION_PROVISION_V1 ';
const STAGES = new Set(['preflight', 'reuse', 'packages', 'configure', 'start', 'verify']);
const ERRORS = Object.freeze({
  INVALID_PROFILE: 'Проверьте адрес VPS, порт SSH и имя пользователя.',
  INVALID_HOST_KEY: 'Сначала подтвердите ключ SSH сервера.',
  PASSWORD_REQUIRED: 'Введите пароль пользователя VPS.',
  HOST_KEY_MISMATCH: 'Ключ SSH сервера изменился. Подключение остановлено.',
  SSH_AUTH_FAILED: 'Сервер не принял пароль пользователя VPS.',
  CONNECTION_FAILED: 'Не удалось подключиться к VPS по SSH.',
  OPERATION_CANCELLED: 'Подготовка VPS отменена.',
  PROVISION_TIMEOUT: 'Подготовка VPS не завершилась вовремя. Проверьте сервер перед повторной попыткой.',
  PROVISION_UNSUPPORTED_OS: 'Автоматическая подготовка поддерживает только Debian и Ubuntu.',
  PROVISION_RIGHTS_REQUIRED: 'Нужен root или sudo без запроса пароля.',
  PROVISION_CONFLICT: 'Порт или файлы прокси уже заняты другой конфигурацией. Изменения остановлены.',
  PROVISION_MISSING_TOOLS: 'На сервере недоступны необходимые системные команды или systemd.',
  PROVISION_PACKAGE_FAILED: 'Не удалось установить tinyproxy-bin. Настройки VPN не изменялись.',
  PROVISION_SERVICE_FAILED: 'Не удалось подготовить или запустить сервис прокси.',
  PROVISION_VERIFY_FAILED: 'Проверка локального прокси или соединения HTTPS на VPS не прошла.',
  PROVISION_BUSY: 'Другой процесс уже подготавливает этот прокси. Повторите позже.',
  PROVISION_FAILED: 'Не удалось подготовить VPS. Подробности этапа — в журнале приложения.',
});
const failure = code => Object.assign(new Error(ERRORS[code] || ERRORS.PROVISION_FAILED), { code: Object.hasOwn(ERRORS, code) ? code : 'PROVISION_FAILED' });
const cancelled = signal => { if (signal?.aborted) throw failure('OPERATION_CANCELLED'); };

function profile({ host, port, username } = {}) {
  if (typeof host !== 'string' || host.length > 253 || host.trim() !== host ||
      !(net.isIP(host) || /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host)) ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof username !== 'string' || !/^[a-z_][a-z0-9_.-]{0,63}$/i.test(username)) throw failure('INVALID_PROFILE');
  return { host, port, username };
}

function createProvisioner({ ClientClass = Client, fs: io = fs,
  scriptPath = path.join(__dirname, '..', 'assets', 'provision-vps.sh'),
  probeTimeoutMs = 20000, prepareTimeoutMs = 180000 } = {}) {
  async function probeHost({ host, port, username, signal } = {}) {
    cancelled(signal);
    const server = profile({ host, port, username });
    return new Promise((resolve, reject) => {
      let client, settled = false, observed;
      const finish = (error, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
        try { client?.destroy(); } catch {}
        if (error) reject(error); else resolve(value);
      };
      const abort = () => finish(failure('OPERATION_CANCELLED'));
      const timer = setTimeout(() => finish(failure('CONNECTION_FAILED')), probeTimeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      try {
        client = new ClientClass();
        const done = () => observed ? finish(null, observed) : finish(failure('CONNECTION_FAILED'));
        client.on('error', done); client.on('close', done);
        client.connect({ ...server, readyTimeout: probeTimeoutMs, tryKeyboard: false,
          authHandler: () => false, hostHash: 'sha256',
          hostVerifier: hash => {
            if (!/^[a-f0-9]{64}$/i.test(hash)) return false;
            observed = { hostKey: hash.toLowerCase(), fingerprint: `SHA256:${Buffer.from(hash, 'hex').toString('base64').replace(/=+$/, '')}` };
            queueMicrotask(() => finish(null, observed));
            return false; // Reject key exchange before ANY authentication, including "none".
          },
        });
      } catch { finish(failure('CONNECTION_FAILED')); }
    });
  }

  async function prepareServer({ server, hostKey, password, signal, log = () => {} } = {}) {
    cancelled(signal);
    const target = profile(server);
    if (typeof hostKey !== 'string' || !/^[a-f0-9]{64}$/i.test(hostKey)) throw failure('INVALID_HOST_KEY');
    if (typeof password !== 'string' || !password.length || password.length > 8192) throw failure('PASSWORD_REQUIRED');
    let script;
    try { script = await io.readFile(scriptPath, 'utf8'); } catch { throw failure('PROVISION_FAILED'); }
    if (typeof script !== 'string' || Buffer.byteLength(script) > 64 * 1024) throw failure('PROVISION_FAILED');
    cancelled(signal);
    const writeLog = (stage, event, details = {}) => {
      try { log({ component: 'provision', stage, event, ...details }); } catch {}
    };
    const started = Date.now();
    writeLog('ssh', 'started');
    return new Promise((resolve, reject) => {
      let client, stream, settled = false, deniedKey = false, stage = 'ssh', result, remoteError;
      let totalBytes = 0, pending = '';
      const finish = error => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
        if (error) { try { stream?.signal('TERM'); } catch {} }
        try { stream?.close(); } catch {}
        try { client?.destroy(); } catch {}
        writeLog(stage, error ? 'failed' : 'completed', { durationMs: Date.now() - started, ...(error ? { code: error.code } : {}) });
        if (error) reject(error); else resolve({ reused: result === 'reused', remotePort: 8899 });
      };
      const abort = () => finish(failure('OPERATION_CANCELLED'));
      const timer = setTimeout(() => finish(failure('PROVISION_TIMEOUT')), prepareTimeoutMs);
      const connectionFailed = error => finish(failure(deniedKey ? 'HOST_KEY_MISMATCH' : error?.level === 'client-authentication' ? 'SSH_AUTH_FAILED' : 'CONNECTION_FAILED'));
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      const line = text => {
        if (!text.startsWith(PREFIX)) return;
        let marker;
        try { marker = JSON.parse(text.slice(PREFIX.length)); } catch { return; }
        if (marker?.event === 'stage' && STAGES.has(marker.stage)) {
          stage = marker.stage; writeLog(stage, 'started');
        } else if (marker?.event === 'error') {
          remoteError = failure(`PROVISION_${marker.code}`);
        } else if (marker?.event === 'result' && ['installed', 'started', 'reused'].includes(marker.status)) {
          result = marker.status;
        }
      };
      const consume = chunk => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > 1024 * 1024) { finish(failure('PROVISION_FAILED')); return; }
        pending += chunk.toString('utf8');
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const current = pending.slice(0, newline).replace(/\r$/, ''); pending = pending.slice(newline + 1);
          if (current.length <= 8192) line(current);
        }
        if (pending.length > 8192) finish(failure('PROVISION_FAILED'));
      };
      try {
        client = new ClientClass();
        client.on('error', connectionFailed);
        client.on('close', () => { if (!settled) finish(failure('CONNECTION_FAILED')); });
        client.once('ready', () => {
          if (settled || signal?.aborted) { abort(); return; }
          client.exec(COMMAND, { pty: false }, (error, channel) => {
            if (error) { finish(failure('PROVISION_FAILED')); return; }
            if (settled) { try { channel.signal('TERM'); channel.close(); } catch {} return; }
            stream = channel;
            stream.on('data', consume);
            stream.on('error', () => finish(failure('PROVISION_FAILED')));
            stream.stderr.on('data', chunk => {
              totalBytes += chunk.length;
              if (totalBytes > 1024 * 1024) finish(failure('PROVISION_FAILED'));
            });
            stream.on('close', code => {
              if (settled) return;
              if (pending) line(pending);
              finish(remoteError || (code === 0 && result ? null : failure(code === 124 || code === 137 ? 'PROVISION_TIMEOUT' : 'PROVISION_FAILED')));
            });
            stream.end(script);
          });
        });
        client.connect({ ...target, password, authHandler: ['password'], tryKeyboard: false,
          hostHash: 'sha256', hostVerifier: hash => {
            const matches = typeof hash === 'string' && hash.toLowerCase() === hostKey.toLowerCase();
            if (!matches) deniedKey = true;
            return matches;
          },
          readyTimeout: Math.min(20000, prepareTimeoutMs), keepaliveInterval: 15000, keepaliveCountMax: 3,
        });
      } catch { finish(failure('PROVISION_FAILED')); }
    });
  }

  return { probeHost, prepareServer };
}

module.exports = { ...createProvisioner(), createProvisioner };
