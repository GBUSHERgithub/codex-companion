'use strict';
const { isIP } = require('node:net');
const { SERVER, HOST_KEY } = require('./tunnel.cjs');
const DEFAULT_SERVER = Object.freeze({ host: SERVER.host, port: SERVER.port, username: SERVER.username, hostKey: HOST_KEY, prepared: false });

function serverAddress(value) {
  if (!value || typeof value !== 'object' || typeof value.host !== 'string' || !isIP(value.host.trim()) ||
      !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 ||
      typeof value.username !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(value.username)) {
    throw new Error('Проверь IP-адрес, SSH-порт (1–65535) и логин сервера.');
  }
  return { host: value.host.trim(), port: value.port, username: value.username };
}
function serverProfile(value) {
  const address = serverAddress(value);
  if (typeof value.hostKey !== 'string' || !/^[a-f0-9]{64}$/i.test(value.hostKey) || typeof value.prepared !== 'boolean') {
    throw new Error('Сначала проверь и подтверди SSH-ключ сервера.');
  }
  return { ...address, hostKey: value.hostKey.toLowerCase(), prepared: value.prepared };
}
function fingerprint(hostKey) { return 'SHA256:' + Buffer.from(hostKey, 'hex').toString('base64').replace(/=+$/, ''); }
module.exports = { DEFAULT_SERVER, serverAddress, serverProfile, fingerprint };
