'use strict';
const { SERVER, Tunnel, verifyProxy } = require('./tunnel.cjs');
const { fingerprint, serverAddress } = require('./server-profile.cjs');
const { prepareServer } = require('./provision.cjs');

// Keep the URL stable across SSH reconnects. ChatGPT inherits it at process start.
const CODEX_PORT = SERVER.localPort + 1;
const messages = {
  preflight: 'Проверяем ОС и права…', packages: 'Устанавливаем прокси…',
  configure: 'Настраиваем прокси…', start: 'Запускаем службу…',
  reuse: 'Проверяем готовую службу…', verify: 'Проверяем службу…'
};

class CodexRoute {
  constructor({ store, changed, launch, beforeLaunch, protect, log, canRetry, autoRetry = () => true,
    tunnel = new Tunnel(), prepare = prepareServer, verify = verifyProxy }) {
    Object.assign(this, { store, changed, launch, beforeLaunch, protect, log, canRetry, autoRetry, tunnel, prepare, verify });
    this.connection = 'disconnected';
    this.statusText = 'Отдельный прокси отключён';
    this.error = store.loadError;
    this.password = '';
    this.attempt = 0;
    this.abort = null;
    this.timer = null;
    this.tunnel.on('lost', error => this.lost(error));
  }
  get enabled() { return this.store.public().enabled; }
  get busy() { return Boolean(this.abort); }
  get ready() { return this.enabled && this.connection === 'connected'; }
  get url() { return this.ready ? this.tunnel.proxyUrl : null; }
  snapshot() {
    const profile = this.store.public();
    return { ...profile, hasSession: Boolean(this.password), busy: this.busy,
      connection: this.connection, statusText: this.statusText, error: this.error,
      fingerprint: profile.server ? fingerprint(profile.server.hostKey) : '' };
  }
  update(connection, text, error = null) {
    this.connection = connection;
    this.statusText = text;
    this.error = error;
    this.changed();
  }
  disconnect() {
    clearTimeout(this.timer);
    this.attempt = 0;
    const abort = this.abort;
    this.abort = null;
    abort?.abort();
    this.password = '';
    this.tunnel.stop();
    this.update('disconnected', 'Отдельный прокси отключён', this.store.loadError);
  }
  setEnabled(enabled) {
    if (this.busy) throw new Error('Сначала дождись завершения подключения.');
    if (enabled === this.enabled) return;
    this.store.setEnabled(enabled);
    this.disconnect();
  }
  forget() {
    if (this.busy) throw new Error('Сначала дождись завершения подключения.');
    this.store.forget();
    this.password = '';
    clearTimeout(this.timer);
    if (this.connection === 'reconnecting') this.disconnect();
    else this.changed();
  }
  configure(profile, payload) {
    if (this.busy) throw new Error('Сначала дождись завершения подключения.');
    this.checkPassword(payload.password);
    this.store.configure(profile);
    this.disconnect();
    return this.connect(payload);
  }
  checkPassword(password) {
    if (typeof password !== 'string' || !password || password.length > 4096) {
      throw new Error('Введи пароль отдельного VPS для Codex.');
    }
  }
  lost(error) {
    if (!this.enabled || this.connection === 'disconnected') return;
    this.abort?.abort();
    this.abort = null;
    this.tunnel.stop();
    this.log({ component: 'codex-ssh', event: 'lost' });
    this.retry(error);
  }
  changeRetry(enabled) {
    clearTimeout(this.timer);
    if (!enabled && this.connection === 'reconnecting') this.update('error', 'Нет подключения к VPS Codex', this.error);
    if (enabled && this.password && this.connection === 'error') { this.attempt = 0; this.retry(new Error(this.error || this.statusText)); }
  }
  retry(error) {
    clearTimeout(this.timer);
    if (!this.password || !this.enabled || !this.autoRetry() || this.attempt >= 5) {
      this.update('error', 'Нет подключения к VPS Codex', error.message);
      return;
    }
    const delay = Math.min(30000, 5000 * 2 ** this.attempt++);
    this.log({component:'codex-ssh',event:'retry-scheduled',attempt:this.attempt,delayMs:delay});
    const run = () => {
      if (!this.password || !this.enabled || !this.autoRetry() || this.busy) return;
      if (!this.canRetry()) { this.timer = setTimeout(run, 1000); return; }
      this.connect({}, { retry: true }).catch(() => {}); // connect reports failures via update()
    };
    this.timer = setTimeout(run, delay);
    this.update('reconnecting', 'Повтор через ' + delay / 1000 + ' сек.', error.message);
  }
  async connect(payload = {}, { launch = false, retry = false } = {}) {
    if (this.busy) throw new Error('Уже подключаем Codex.');
    const { enabled, server, rememberPassword } = this.store.public();
    if (!enabled || !server) throw new Error(this.store.loadError || 'Настрой отдельный VPS для Codex.');
    const remember = payload.remember === undefined ? rememberPassword : payload.remember === true;
    const abort = new AbortController();
    const { signal } = abort;
    let checking = false;
    this.abort = abort;
    clearTimeout(this.timer);
    if (!retry) this.attempt = 0;
    try {
      const password = payload.password || this.password || this.store.reveal();
      this.checkPassword(password);
      this.protect(password);
      if (retry && server.prepared) this.password = password;
      let reconnect = !this.ready || password !== this.password;
      if (launch) {
        this.update(this.connection, 'Готовим запуск Codex…');
        if (await this.beforeLaunch(signal)) reconnect = true;
        signal.throwIfAborted();
      }
      if (reconnect) {
        this.update('connecting', 'Подключаем VPS для Codex…');
        this.tunnel.stop();
        this.tunnel.config = { ...SERVER, ...serverAddress(server), localPort: CODEX_PORT };
        this.tunnel.hostKey = server.hostKey;
        if (!server.prepared) {
          await this.prepare({ server: serverAddress(server), hostKey: server.hostKey, password, signal,
            log: event => {
              if (!signal.aborted && messages[event.stage]) this.update('connecting', messages[event.stage]);
            } });
          signal.throwIfAborted();
          this.store.setPrepared();
        }
        await this.tunnel.connect(password);
        signal.throwIfAborted();
      }
      this.update(this.connection, 'Проверяем прокси для Codex…');
      checking = true;
      await this.verify(this.tunnel.proxyUrl, null);
      signal.throwIfAborted();
      checking = false;
      this.password = password;
      if (remember && (!rememberPassword || payload.password)) this.store.remember(password);
      if (!remember && rememberPassword) this.store.forget();
      this.attempt = 0;
      this.log({ component: 'codex-ssh', event: 'verified' });
      this.update('connected', launch ? 'Открываем Codex…' : 'Прокси для Codex подключён');
      if (launch) {
        await this.launch(this.url, signal);
        signal.throwIfAborted();
        this.update('connected', 'Codex открыт через отдельный VPS');
      }
      return { ok: true };
    } catch (error) {
      if (signal.aborted) throw new Error('Подключение Codex прервано.');
      this.log({component:'codex-ssh', event:'failed', code:error.code, tunnelConnected:this.ready && !checking});
      if (this.ready && !checking) this.update('connected', 'Прокси для Codex подключён', error.message);
      else {
        this.tunnel.stop();
        if (retry) this.retry(error);
        else this.update('error', 'Не удалось подключить VPS для Codex', error.message);
      }
      throw error;
    } finally {
      if (this.abort === abort) { this.abort = null; this.changed(); }
    }
  }
}
module.exports = { CodexRoute, CODEX_PORT };
