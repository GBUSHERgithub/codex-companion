'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once, EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const { Server, utils } = require('ssh2');
const { Tunnel, connectionError } = require('../src/tunnel.cjs');

function sshField(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function openSshEd25519Key(privateKey = crypto.generateKeyPairSync('ed25519').privateKey) {
  // ssh2 1.17's exporter strips all leading zero bytes from the public key.
  // Native JWK export preserves its fixed 32-byte value; encode it as OpenSSH.
  const jwk = privateKey.export({ format: 'jwk' });
  const publicBytes = Buffer.from(jwk.x, 'base64url');
  const seed = Buffer.from(jwk.d, 'base64url');
  assert.equal(publicBytes.length, 32); assert.equal(seed.length, 32);
  const publicBlob = Buffer.concat([sshField('ssh-ed25519'), sshField(publicBytes)]);
  const check = crypto.randomBytes(4);
  let privateBlob = Buffer.concat([
    check, check, publicBlob, sshField(Buffer.concat([seed, publicBytes])), sshField('ephemeral-test-only'),
  ]);
  const padding = Buffer.from(Array.from({ length: 8 - privateBlob.length % 8 }, (_, i) => i + 1));
  privateBlob = Buffer.concat([privateBlob, padding]);
  const encoded = Buffer.concat([
    Buffer.from('openssh-key-v1\0'), sshField('none'), sshField('none'), sshField(Buffer.alloc(0)),
    Buffer.from([0, 0, 0, 1]), sshField(publicBlob), sshField(privateBlob),
  ]).toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${encoded}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

// Every key, password and network listener here is ephemeral and local to the test.
async function sshFixture(t, { password = 'local-test-password', acceptForward = true } = {}) {
  const privateKey = openSshEd25519Key();
  const parsedKey = utils.parseKey(privateKey);
  assert.ok(!(parsedKey instanceof Error), 'Ephemeral test host key must parse successfully');
  const hostKey = crypto.createHash('sha256').update(parsedKey.getPublicSSH()).digest('hex');
  const clients = new Set(), forwards = [];
  let authentications = 0;
  const server = new Server({ hostKeys: [privateKey] }, client => {
    clients.add(client);
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    client.on('authentication', ctx => {
      authentications++;
      if (ctx.method === 'password' && ctx.username === 'test-user' && ctx.password === password) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => client.on('tcpip', (accept, reject, info) => {
      forwards.push(info);
      if (!acceptForward) { reject(); return; }
      const channel = accept();
      channel.on('error', () => {});
      channel.on('data', data => channel.write(data));
    }));
  });
  server.on('error', () => {});
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const tunnel = new Tunnel({ hostKey, server: {
    host: '127.0.0.1', port: server.address().port, username: 'test-user', remotePort: 8899, localPort: 0
  } });
  t.after(async () => {
    tunnel.stop();
    for (const client of clients) client.end();
    await new Promise(resolve => server.close(resolve));
  });
  return { tunnel, clients, forwards, password, get authentications() { return authentications; } };
}

test('test host-key encoding preserves a leading zero public-key byte', () => {
  // Deliberately synthetic, public test data: this seed yields a key starting 0x00.
  // Never use this deterministic key outside this regression test.
  const seed = Buffer.alloc(32); seed.writeUInt32BE(135);
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8',
  });
  const expectedPublic = Buffer.from(crypto.createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url');
  assert.equal(expectedPublic[0], 0);
  const parsed = utils.parseKey(openSshEd25519Key(privateKey));
  assert.ok(!(parsed instanceof Error), 'Leading-zero Ed25519 key must remain valid');
  assert.deepEqual(parsed.getPublicSSH().subarray(-32), expectedPublic);
  const message = Buffer.from('synthetic-fixture-verification');
  const signature = parsed.sign(message);
  assert.ok(Buffer.isBuffer(signature));
  assert.equal(parsed.verify(message, signature), true);
});

test('pinned SSH host forwards bytes only to the remote loopback proxy and stop closes sockets', { timeout: 10000 }, async t => {
  const { tunnel, password, forwards } = await sshFixture(t);
  await tunnel.connect(password);
  const address = tunnel.server.address();
  assert.equal(address.address, '127.0.0.1');
  const socket = net.connect(address.port, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  const received = once(socket, 'data'); socket.write('local-forward-test');
  assert.equal((await received)[0].toString(), 'local-forward-test');
  assert.equal(forwards.length, 1);
  assert.equal(forwards[0].destIP, '127.0.0.1'); assert.equal(forwards[0].destPort, 8899);
  assert.equal(tunnel.sockets.size, 1);
  const closed = once(socket, 'close'); tunnel.stop(); await closed;
  assert.equal(tunnel.sockets.size, 0); assert.equal(tunnel.server, null); assert.equal(tunnel.client, null);
  const probe = net.connect(address.port, '127.0.0.1');
  const [error] = await once(probe, 'error'); assert.equal(error.code, 'ECONNREFUSED');
});

test('changed SSH host key fails before any authentication attempt', { timeout: 10000 }, async t => {
  const fixture = await sshFixture(t);
  fixture.tunnel.hostKey = '00'.repeat(32);
  await assert.rejects(fixture.tunnel.connect(fixture.password), /Ключ сервера отличается/);
  assert.equal(fixture.authentications, 0);
  assert.equal(fixture.tunnel.server, null);
});

test('wrong password returns a mapped error without leaking the supplied password', { timeout: 10000 }, async t => {
  const fixture = await sshFixture(t);
  const supplied = 'intentionally-wrong-local-password';
  await assert.rejects(fixture.tunnel.connect(supplied), error => {
    assert.match(error.message, /Сервер не принял пароль/);
    assert.ok(!error.message.includes(supplied)); return true;
  });
  assert.equal(fixture.tunnel.server, null); assert.equal(fixture.tunnel.client, null);
});

test('connection loss emits one event and releases the local listening port', { timeout: 10000 }, async t => {
  const fixture = await sshFixture(t);
  await fixture.tunnel.connect(fixture.password);
  let losses = 0; fixture.tunnel.on('lost', () => losses++);
  const lost = once(fixture.tunnel, 'lost');
  for (const client of fixture.clients) client.end();
  const [error] = await lost;
  assert.match(error.message, /Соединение с VPS прервалось/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(losses, 1); assert.equal(fixture.tunnel.server, null); assert.equal(fixture.tunnel.sockets.size, 0);
});

test('occupied local port fails cleanly without leaving an SSH connection', { timeout: 10000 }, async t => {
  const occupied = net.createServer(); occupied.listen(0, '127.0.0.1'); await once(occupied, 'listening');
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const fixture = await sshFixture(t);
  fixture.tunnel.config = { ...fixture.tunnel.config, localPort: occupied.address().port };
  await assert.rejects(fixture.tunnel.connect(fixture.password), /Порт приложения занят/);
  assert.equal(fixture.tunnel.client, null); assert.equal(fixture.tunnel.server, null);
});

test('rejected forwarding closes that socket while preserving the authenticated tunnel', { timeout: 10000 }, async t => {
  const fixture = await sshFixture(t, { acceptForward: false });
  await fixture.tunnel.connect(fixture.password);
  const serverClosed = new Promise(resolve => fixture.tunnel.server.once('connection', accepted => accepted.once('close', resolve)));
  const socket = net.connect(fixture.tunnel.server.address().port, '127.0.0.1'); socket.on('error', () => {});
  await once(socket, 'close');
  await serverClosed;
  assert.ok(fixture.tunnel.client); assert.ok(fixture.tunnel.server);
  assert.equal(fixture.tunnel.sockets.size, 0);
});

test('stop rejects an in-flight connection, and late ready events cannot resurrect it', async () => {
  let fake;
  class PendingClient extends EventEmitter {
    constructor() { super(); fake = this; }
    connect() {}
    destroy() { this.destroyed = true; }
  }
  const tunnel = new Tunnel({ ClientClass: PendingClient, server: {host:'192.0.2.1',port:22,username:'test'}, hostKey:'ab'.repeat(32) });
  const connecting = tunnel.connect('ephemeral-test-password');
  tunnel.stop(); await assert.rejects(connecting, /отменено/);
  fake.emit('ready'); fake.emit('close');
  assert.equal(fake.destroyed, true); assert.equal(tunnel.server, null); assert.equal(tunnel.client, null);
});

test('raw upstream error text is never included in mapped connection errors', () => {
  const raw = 'internal-test-diagnostic-do-not-expose';
  assert.ok(!connectionError(new Error(raw)).includes(raw));
  assert.match(connectionError({ message: raw, code: 'ECONNREFUSED' }), /отклонил/);
  assert.match(connectionError({ message: 'timed out ' + raw }), /вовремя/);
});
test('two local SSH servers remain isolated during simultaneous forwarding and independent shutdown', {timeout: 10000}, async t=>{
  const a=await sshFixture(t,{password:'test-main'});
  const b=await sshFixture(t,{password:'test-codex'});
  await Promise.all([a.tunnel.connect(a.password), b.tunnel.connect(b.password)]);
  async function send(f, text) {
    const s=net.connect(f.tunnel.server.address().port,'127.0.0.1');
    s.on('error',()=>{});
    await once(s,'connect');
    const data=once(s,'data');
    s.write(text);
    assert.equal((await data)[0].toString(),text);
    s.destroy();
  }
  await Promise.all([send(a,'primary'),send(b,'dedicated')]);
  assert.equal(a.forwards.length,1);assert.equal(b.forwards.length,1);
  b.tunnel.stop();await send(a,'primary survives');
  assert.equal(a.forwards.length,2);
});

test('an empty public tunnel refuses credentials before opening any connection', async () => {
  let created=false;
  const tunnel=new Tunnel({ClientClass:class {constructor(){created=true;}}});
  await assert.rejects(tunnel.connect('test'),/Настрой VPS/);
  assert.equal(created,false);
});
