'use strict';

const fs = require('node:fs');
const { performance } = require('node:perf_hooks');

const DAY = 86_400_000;
const HALF_HOUR = 1_800_000;
const PERIOD = 30_000;
const KEYS = ['main', 'ai'];

// Only these fixed labels cross the renderer boundary. Neither error messages
// nor connection parameters, process arguments or raw log records are copied.
const notices = new Map([
  ['app.start', ['app', 'Компаньон запущен']],
  ['app.quit', ['app', 'Компаньон закрыт']],
  ['sites.applied', ['app', 'Маршруты сайтов применены']],
  ['sites.fallback', ['app', 'Маршруты VPS работают с сохранёнными правилами Windows']],
  ['sites.refreshed', ['app', 'Правила Windows снова доступны']],
  ['sites.cache-failed', ['app', 'Правила Windows доступны только до выхода из Компаньона', true]],
  ['sites.restored', ['app', 'Исходные правила Windows восстановлены']],
  ['sites.external', ['app', 'Изменения прокси другой программой сохранены']],
  ['sites.failed', ['app', 'Не удалось применить правила для сайтов', true]],
  ['app.startup-failed', ['app', 'Ошибка запуска Компаньона', true]],
  ['app.uncaught-exception', ['app', 'Ошибка Компаньона', true]],
  ['app.action-error', ['app', 'Не удалось выполнить действие', true]],
  ['ui.load-failed', ['app', 'Не удалось открыть окно', true]],
  ['ui.process-gone', ['app', 'Окно закрылось неожиданно', true]],
  ['ssh.lost', ['main', 'Связь потеряна', true]],
  ['codex-ssh.lost', ['ai', 'Связь потеряна', true]],
  ['proxy.verified', ['main', 'Подключение проверено']],
  ['codex-ssh.verified', ['ai', 'Подключение проверено']],
  ['connection.failed', ['main', 'Не удалось подключиться', true]],
  ['codex-ssh.failed', ['ai', 'Не удалось подключиться', true]],
  ['connection.manual-disconnect', ['main', 'Отключено вручную']],
  ['codex-ssh.manual-disconnect', ['ai', 'Отключено вручную']],
  ['connection.retry-scheduled', ['main', 'Назначена повторная попытка']],
  ['codex-ssh.retry-scheduled', ['ai', 'Назначена повторная попытка']],
  ['server.profile-confirmed', ['main', 'Настройки сервера изменены']],
  ['server.wizard-failed', ['app', 'Ошибка настройки сервера', true]],
  ['codex.launch-success', ['app', 'Codex открыт']],
  ['discord.launch-success', ['main', 'Discord открыт']],
  ['discord.already-open', ['main', 'Discord уже работает']],
  ['discord.startup-failed', ['main', 'Discord не запущен', true]],
  ['vscode.launch-success', ['main', 'VS Code открыт']],
  ['usage.refresh-success', ['app', 'Лимиты обновлены']],
  ['usage.refresh-failed', ['app', 'Не удалось обновить лимиты', true]],
  ['cisco.completed', ['cisco', 'Состояние Cisco обновлено']],
  ['cisco.failed', ['cisco', 'Ошибка Cisco VPN', true]],
  ['cisco.action-failed', ['cisco', 'Ошибка Cisco VPN', true]],
  ['cisco.shortcut-failed', ['cisco', 'Ошибка Cisco VPN', true]],
  ['cisco.shortcut-registration-failed', ['cisco', 'Горячая клавиша недоступна', true]],
  ['voice.first-inbound', ['main', 'Голосовой канал активен']],
  ['voice.error', ['main', 'Ошибка голосового канала', true]],
  ['voice.service-error', ['main', 'Ошибка службы голоса', true]],
  ['voice.service-start-failed', ['main', 'Служба голоса не запущена', true]],
  ['voice.service-restored', ['main', 'Служба голоса восстановлена']],
  ['diagnostics.open-log-failed', ['app', 'Не удалось открыть журнал', true]]
]);
const names = {main: 'Основной VPS', ai: 'Отдельный VPS', app: 'Компаньон', cisco: 'Cisco VPN'};
const reasons = new Map([
  ['INVALID_PROFILE', 'Проверьте адрес VPS, порт SSH и имя пользователя.'],
  ['INVALID_HOST_KEY', 'Ключ сервера не подтверждён.'],
  ['HOST_KEY_MISMATCH', 'Ключ сервера изменился. Подключение остановлено.'],
  ['SSH_AUTH_FAILED', 'Сервер не принял пароль.'],
  ['PASSWORD_REQUIRED', 'Требуется пароль VPS.'],
  ['CONNECTION_FAILED', 'Нет соединения с сервером по SSH.'],
  ['PROVISION_VERIFY_FAILED', 'Проверка прокси на сервере не прошла.'],
  ['PROVISION_TIMEOUT', 'Сервер не завершил настройку вовремя.'],
  ['PROVISION_CONFLICT', 'Порт или файлы прокси уже заняты.'],
  ['EADDRINUSE', 'Локальный порт занят.'],
  ['ECONNREFUSED', 'Сервер отклонил соединение.'],
  ['ETIMEDOUT', 'Сервер не ответил вовремя.'],
  ['CISCO_AUTH_FAILED', 'Cisco отклонил авторизацию.'],
  ['CISCO_CERTIFICATE_REQUIRED', 'Требуется проверка сертификата в Cisco.'],
  ['CISCO_INTERACTION_REQUIRED', 'Требуется подтверждение в Cisco.'],
  ['CISCO_TIMEOUT', 'Cisco не подтвердил результат вовремя.'],
  ['CISCO_TOTP_FAILED', 'Не удалось получить одноразовый код Cisco.'],
  ['CISCO_NOT_FOUND', 'Не найден клиент Cisco.'],
]);
const blank = () => ({samples: [], outages: [], active: null, pending: null, lastClient: null, ms: null, at: null});

// The log rotates at 1 MiB. Bound this read even if an unrelated, very large
// file was placed in its directory. A partial line never enters the journal.
function replay(file, accept) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const info = fs.fstatSync(fd);
    if (!info.isFile()) return;
    const buffer = Buffer.alloc(Math.min(info.size, 1024 * 1024));
    const start = info.size - buffer.length;
    const size = fs.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8', 0, size).split('\n');
    if (start) lines.shift();
    for (const line of lines) {
      if (!line || line.length > 65536) continue;
      try { accept(JSON.parse(line)); } catch { /* Ignore incomplete records. */ }
    }
  } catch { /* The first run may not yet have a log. */ }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

class Quality {
  constructor({ file, routes = () => ({}), changed = () => {}, now = Date.now,
    monotonic = () => performance.now(), timeoutMs = 5000 } = {}) {
    Object.assign(this, {routes, changed, now, monotonic, timeoutMs});
    this.stats = { main: blank(), ai: blank() };
    this.events = [];
    this.timer = null;
    this.cisco = null;
    if (file) {
      const last = now();
      const accept = record => {
        if (typeof record?.timestamp !== 'string') return;
        const at = Date.parse(record.timestamp);
        if (at >= last - DAY && at <= last) this._event(record, at, true);
      };
      replay(file + '.1', accept);
      replay(file, accept);
      // A crash or power-off is not a measurement of VPS downtime.
      this._endSession();
    }
  }

  _endSession() {
    this.cisco = null;
    for (const key of KEYS) {
      const s = this.stats[key];
      if (s.active) s.outages = s.outages.filter(x => x !== s.active);
      s.active = null;
    }
  }

  _event(record, at, historical) {
    if (typeof record?.component !== 'string' || typeof record.event !== 'string') return;
    const tag = record.component + '.' + record.event;
    const entry = notices.get(tag);
    if (!entry) return;
    let [where, title, error = false] = entry;
    if (record.code === 'CISCO_CANCELLED' || record.code === 'OPERATION_CANCELLED') return;
    let more = error ? reasons.get(record.code) || '' : '';
    if (tag === 'app.start' || tag === 'app.quit') this._endSession();
    if (tag === 'cisco.completed') {
      // Background VPN status polls must not bury real user actions.
      if (!['connected', 'disconnected'].includes(record.stage) || this.cisco === record.stage) return;
      this.cisco = record.stage;
      title = record.stage === 'connected' ? 'Cisco подключён' : 'Cisco отключён';
    }
    if ((tag === 'connection.failed' || tag === 'codex-ssh.failed') && record.tunnelConnected === true) {
      title = 'Приложение не запущено';
      more = 'Подключение к серверу работает. Не удалось открыть приложение.';
    }
    if (record.event === 'retry-scheduled' && Number.isSafeInteger(record.delayMs) && record.delayMs > 0 && record.delayMs <= 60000) {
      more = 'Повторное подключение через ' + Math.ceil(record.delayMs / 1000) + ' с.';
    }
    if (record.event === 'lost') {
      const s = this.stats[where];
      this._clearMeasurement(where);
      if (s.active) return;
      s.active = {at, durationMs: null};
      s.outages.unshift(s.active);
      if (s.outages.length > 100) s.outages.length = 100;
      more = 'Соединение с сервером было прервано.';
    }
    if (record.event === 'verified' || record.event === 'manual-disconnect') {
      const s = this.stats[where];
      const connected = record.event === 'verified';
      if (s.active) {
        s.active.durationMs = Math.max(0, at - s.active.at);
        if (connected) {
          title = 'Связь восстановлена';
          more = 'Время без связи — ' + Math.max(1, Math.round(s.active.durationMs / 1000)) + ' с.';
        }
        s.active = null;
      }
      if (!connected) this._clearMeasurement(where);
      // CodexRoute logs verification immediately before switching to connected.
      if (connected && !historical) queueMicrotask(() => this.sample(where));
    }
    more ||= names[where] + ' · ' + title;
    const previous = this.events[0];
    if (previous && previous.where === where && previous.title === title && previous.more === more &&
      at >= previous.at && at - previous.at < (where === 'cisco' ? 60_000 : 1_000)) return;
    this.events.unshift({at, where, title, more, error});
    if (this.events.length > 100) this.events.length = 100;
  }

  feed(record) {
    this._event(record, this.now(), false);
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const key of KEYS) this.sample(key);
    }, PERIOD);
    this.timer.unref?.();
    for (const key of KEYS) this.sample(key);
  }

  _clearMeasurement(key) {
    const s = this.stats[key];
    s.pending?.cancel();
    s.lastClient = null;
    s.at = s.ms = null;
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    for (const key of KEYS) this._clearMeasurement(key);
  }

  _route(key) {
    try { return this.routes()?.[key]; } catch { return null; }
  }

  // Time a single channel-open acknowledgement over the existing, authenticated
  // SSH connection. No new login, HTTP request or third-party ping is needed.
  sample(key) {
    if (!this.timer || !KEYS.includes(key)) return Promise.resolve(null);
    const s = this.stats[key];
    const route = this._route(key);
    const client = route?.client;
    const port = route?.config?.remotePort;
    if (typeof client?.forwardOut !== 'function' || !Number.isInteger(port) || port < 1 || port > 65535) {
      this._clearMeasurement(key);
      return Promise.resolve(null);
    }
    if (s.pending?.client === client) return s.pending.promise;
    if (s.lastClient !== client || s.pending) this._clearMeasurement(key);
    let resolve, timer;
    const promise = new Promise(done => { resolve = done; });
    const token = {client, promise, cancel: () => finish(null, true)};
    s.pending = token;
    const finish = (ms, cancelled = false) => {
      if (s.pending !== token) return;
      clearTimeout(timer);
      s.pending = null;
      if (cancelled || !this.timer || this._route(key)?.client !== client) return resolve(null);
      const at = this.now();
      s.lastClient = client;
      s.ms = ms;
      s.at = at;
      if (ms !== null) {
        s.samples.push({at, ms});
        s.samples = s.samples.filter(x => at - x.at <= HALF_HOUR).slice(-90);
      }
      resolve(ms);
      try { this.changed(); } catch { /* A closed window must not affect SSH. */ }
    };
    timer = setTimeout(() => finish(null), this.timeoutMs);
    timer.unref?.();
    const start = this.monotonic();
    try {
      client.forwardOut('127.0.0.1', 0, '127.0.0.1', port, (err, channel) => {
        const elapsed = this.monotonic() - start;
        // Also release late results, even if the tunnel has since been replaced.
        if (channel) {
          channel.on?.('error', () => {});
          try { channel.destroy(); } catch { /* The SSH client was closed. */ }
        }
        finish(!err && channel && elapsed >= 0 && elapsed <= this.timeoutMs
          ? Math.max(1, Math.round(elapsed)) : null);
      });
    } catch { finish(null); }
    return promise;
  }

  snapshot() {
    const now = this.now();
    const view = key => {
      const s = this.stats[key];
      const current = s.lastClient && this._route(key)?.client === s.lastClient && now - s.at <= 2 * PERIOD;
      return {
        ms: current ? s.ms : null, at: current ? s.at : null,
        samples: s.samples.filter(x => now - x.at <= HALF_HOUR).map(x => ({...x})),
        outages: s.outages.filter(x => now - x.at <= DAY).map(x => ({...x})),
      };
    };
    return {main: view('main'), ai: view('ai'), events: this.events.filter(x => now - x.at <= DAY).map(x => ({...x}))};
  }
}

module.exports = {Quality};
