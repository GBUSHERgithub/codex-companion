'use strict';
const net = require('node:net');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { EventEmitter } = require('node:events');
const run = promisify(execFile);
const SERVER = Object.freeze({ host: '203.0.113.10', port: 22, username: 'root', remotePort: 8899, localPort: 18899 });
const HOST_KEY = '0'.repeat(64);

function connectionError(error) {
  if (error.level === 'client-authentication') return 'Сервер не принял пароль. Введи пароль VPS ещё раз.';
  if (/fingerprint|host denied|host key/i.test(error.message || '')) return 'Ключ сервера отличается от сохранённого. Подключение остановлено.';
  if (error.code === 'EADDRINUSE') return 'Порт приложения занят. Закрой другую копию Codex Companion и повтори.';
  if (error.code === 'ECONNREFUSED') return 'VPS отклонил подключение. Проверь доступность сервера.';
  if (/timed out|timeout/i.test(error.message || '')) return 'VPS не ответил вовремя. Проверь интернет и повтори подключение.';
  return 'Соединение с VPS прервалось. Проверь интернет и повтори подключение.';
}

class Tunnel extends EventEmitter {
  constructor({ ClientClass = require('ssh2').Client, server = SERVER, hostKey = HOST_KEY } = {}) {
    super(); this.ClientClass = ClientClass; this.config = server; this.hostKey = hostKey;
    this.sockets = new Set(); this.client = null; this.server = null; this.generation = 0;
  }
  get proxyUrl() { return `http://127.0.0.1:${this.config.localPort}`; }
  async connect(password) {
    if (this.hostKey === HOST_KEY || this.config.host === SERVER.host) throw Error('Настройте свой VPS и подтвердите ключ SSH.');
    this.stop();
    const generation = this.generation;
    const client = new this.ClientClass(); this.client = client;
    await new Promise((resolve, reject) => {
      let ready = false, settled = false;
      const fail = error => {
        if (generation !== this.generation) return;
        this.cancelPending = null;
        this.stop();
        const safe = new Error(connectionError(error));
        if (!settled) { settled = true; reject(safe); }
        else if (ready) this.emit('lost', safe);
      };
      this.cancelPending = () => { if (!settled) { settled = true; reject(new Error('Подключение отменено.')); } };
      client.on('error', fail);
      client.on('close', () => fail(new Error('Connection closed')));
      client.once('ready', () => {
        if (generation !== this.generation) return;
        const server = net.createServer(socket => {
          this.sockets.add(socket);
          socket.on('error', () => socket.destroy());
          socket.on('close', () => this.sockets.delete(socket));
          client.forwardOut('127.0.0.1', socket.remotePort || 0, '127.0.0.1', this.config.remotePort, (error, stream) => {
            if (error || socket.destroyed || generation !== this.generation) { stream?.destroy(); socket.destroy(); return; }
            stream.on('error', () => socket.destroy());
            socket.on('close', () => stream.destroy());
            stream.on('close', () => socket.destroy());
            socket.pipe(stream).pipe(socket);
          });
        });
        this.server = server;
        server.maxConnections = 64;
        server.on('error', fail);
        server.listen({ host: '127.0.0.1', port: this.config.localPort, exclusive: true }, () => {
          if (generation !== this.generation) return;
          ready = true; settled = true; this.cancelPending = null; resolve();
        });
      });
      client.connect({
        host: this.config.host, port: this.config.port, username: this.config.username, password,
        hostHash: 'sha256', hostVerifier: hash => hash === this.hostKey,
        readyTimeout: 20000, keepaliveInterval: 15000, keepaliveCountMax: 3,
        tryKeyboard: false
      });
    });
  }
  stop() {
    this.generation++;
    const cancel = this.cancelPending; this.cancelPending = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.server?.close(); this.server = null;
    this.client?.destroy(); this.client = null;
    cancel?.();
  }
}

async function verifyProxy(proxyUrl, expectedIp = SERVER.host) {
  const curl = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe') : '/usr/bin/curl';
  let stdout;
  try {
    ({ stdout } = await run(curl, ['--silent', '--show-error', '--fail', '--connect-timeout', '8', '--max-time', '20', '--proxy', proxyUrl,
      '--noproxy', 'localhost,127.0.0.1', 'https://api.ipify.org'], { windowsHide: true, timeout: 23000, maxBuffer: 8192 }));
  } catch { throw new Error('Туннель открыт, но проверка интернета через VPS не прошла. Повтори подключение.'); }
  const ip = stdout.trim();
  if (!net.isIP(ip) || (expectedIp !== null && ip !== expectedIp)) throw new Error('Проверка подключения вернула другой IP. Codex не запущен.');
  return ip;
}
module.exports = { Tunnel, verifyProxy, SERVER, HOST_KEY, connectionError };
