'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { SettingsStore, DEFAULTS } = require('../src/settings.cjs');
const TEST_SERVER = {host: '192.0.2.1', port: 22, username: 'tester', hostKey: '23'.repeat(32), prepared: true};

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-settings-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = crypto.randomBytes(32);
  const protectedStorage = {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      const nonce = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
    },
    decryptString(value) {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
    }
  };
  const store=new SettingsStore(directory, protectedStorage);
  store.replaceServer(TEST_SERVER);
  return { directory, protectedStorage, store };
}

test('password survives store reload only in encrypted form and is excluded from public settings', t => {
  const { directory, protectedStorage, store } = fixture(t);
  const password = crypto.randomBytes(36).toString('base64');
  assert.equal(store.hasPassword(), false);
  store.remember(password);
  const saved = fs.readFileSync(store.file, 'utf8');
  assert.ok(!saved.includes(password)); assert.equal(store.hasPassword(), true);
  assert.ok(!JSON.stringify(store.public()).includes(password)); assert.ok(!('encryptedPassword' in store.public()));
  assert.equal(new SettingsStore(directory, protectedStorage).reveal(), password);
  assert.equal(fs.existsSync(store.file + '.tmp'), false);
});

test('forget removes the encrypted password and disables automatic connection', t => {
  const { directory, protectedStorage, store } = fixture(t);
  store.remember('local-test-password'); store.save({ autoConnect: true, showWidget: false });
  store.forget();
  const reloaded = new SettingsStore(directory, protectedStorage);
  assert.equal(reloaded.hasPassword(), false); assert.equal(reloaded.reveal(), '');
  assert.equal(reloaded.public().autoConnect, false); assert.equal(reloaded.public().rememberPassword, false);
  assert.equal(reloaded.public().showWidget, false);
  assert.equal(JSON.parse(fs.readFileSync(store.file, 'utf8')).encryptedPassword, null);
});

test('unavailable protected storage never falls back to writing a plaintext password', t => {
  const { directory, store } = fixture(t);
  const initial = fs.readFileSync(store.file);
  store.crypto.isEncryptionAvailable = () => false;
  assert.throws(() => store.remember('local-test-password'), /Защищённое хранение Windows недоступно/);
  assert.equal(store.hasPassword(), false); assert.deepEqual(fs.readFileSync(store.file), initial);
});

test('another encryption key or corrupted secret produces a safe recovery message', t => {
  const first = fixture(t), second = fixture(t);
  first.store.remember('local-test-password');
  const differentUser = new SettingsStore(first.directory, second.protectedStorage);
  assert.throws(() => differentUser.reveal(), /Windows не смогла расшифровать/);
  first.store.secret = 'not-a-valid-encrypted-record';
  assert.throws(() => first.store.reveal(), /Введи его заново/);
});

test('malformed settings recover with defaults and a visible load error', t => {
  const { directory, protectedStorage, store } = fixture(t);
  fs.writeFileSync(store.file, '{ incomplete json');
  const reloaded = new SettingsStore(directory, protectedStorage);
  assert.deepEqual(reloaded.public(), DEFAULTS); assert.equal(reloaded.hasPassword(), false);
  assert.match(reloaded.loadError, /Не удалось прочитать настройки/);
});

test('settings discard unknown keys and values with the wrong type', t => {
  const { directory, protectedStorage, store } = fixture(t);
  store.save({ showWidget: false, autoConnect: 'true', cliPath: 42, injected: 'unexpected-value', encryptedPassword: 'bad' });
  const reloaded = new SettingsStore(directory, protectedStorage);
  assert.equal(reloaded.public().showWidget, false); assert.equal(reloaded.public().autoConnect, false);
  assert.equal(reloaded.public().cliPath, ''); assert.equal(reloaded.hasPassword(), false);
  assert.ok(!fs.readFileSync(store.file, 'utf8').includes('unexpected-value'));
  const copy = reloaded.public(); copy.showWidget = true;
  assert.equal(reloaded.public().showWidget, false);
});

test('a failed atomic save leaves the prior in-memory settings and password intact', t => {
  const { directory, store } = fixture(t);
  store.remember('local-test-password');
  const previous = store.public(), previousSecret = store.secret;
  const invalidDestination = path.join(directory, 'directory-not-file'); fs.mkdirSync(invalidDestination);
  store.file = invalidDestination;
  assert.throws(() => store.save({ showWidget: false }));
  assert.deepEqual(store.public(), previous); assert.equal(store.secret, previousSecret);
  assert.equal(store.reveal(), 'local-test-password');
});

test('per-display position and pin survive reload and malformed entries never reach window geometry', t => {
  const { directory, protectedStorage, store } = fixture(t);
  store.save({ widgetDisplays: { '1': { verticalPosition: .7, pinned: true }, '-2': { verticalPosition: 9, pinned: false },
    bad: { verticalPosition: .5, pinned: true }, '3': { verticalPosition: 'NaN', pinned: true } } });
  const reloaded = new SettingsStore(directory, protectedStorage);
  assert.deepEqual(reloaded.public().widgetDisplays, { '1': { verticalPosition: .7, pinned: true }, '-2': { verticalPosition: 1, pinned: false } });
  const copy = reloaded.public(); copy.widgetDisplays['1'].verticalPosition = 0;
  assert.equal(reloaded.public().widgetDisplays['1'].verticalPosition, .7);
  store.save({ widgetDisplays: null }); assert.deepEqual(store.public().widgetDisplays, {});
});

test('legacy settings without an identified server discard encrypted credentials', t => {
  const { directory, protectedStorage, store } = fixture(t);
  store.remember('legacy-test-password');
  const saved = JSON.parse(fs.readFileSync(store.file)); delete saved.server;
  fs.writeFileSync(store.file, JSON.stringify(saved));
  const restored = new SettingsStore(directory, protectedStorage);
  assert.equal(restored.public().server, null);
  assert.equal(restored.reveal(), '');
  assert.throws(()=>restored.remember('test'), /основной VPS/);
});

test('changing server is atomic and cannot carry the previous saved password to a new host', t => {
  const { directory, protectedStorage, store } = fixture(t);
  store.remember('previous-host-password'); store.save({ autoConnect: true });
  const next = { host: '192.0.2.42', port: 2222, username: 'admin', hostKey: 'ab'.repeat(32), prepared: true };
  assert.throws(() => store.save({ server: next }), /подтвердить/);
  store.replaceServer(next);
  const restored = new SettingsStore(directory, protectedStorage);
  assert.equal(restored.hasPassword(), false); assert.equal(restored.public().autoConnect, false);
  assert.equal(restored.public().server.prepared, false); assert.equal(restored.public().server.host, next.host);
  restored.public().server.host = 'changed'; assert.equal(restored.public().server.host, next.host);
});

test('an invalid profile never restores an unrelated password onto the default server', t => {
  const { directory, protectedStorage, store } = fixture(t);
  store.remember('private-password'); store.save({ autoConnect: true });
  const saved = JSON.parse(fs.readFileSync(store.file)); saved.server = { ...TEST_SERVER, hostKey: '' };
  fs.writeFileSync(store.file, JSON.stringify(saved));
  const restored = new SettingsStore(directory, protectedStorage);
  assert.equal(restored.hasPassword(), false); assert.equal(restored.public().autoConnect, false); assert.ok(restored.loadError);
});


test('light and dark themes persist while invalid stored or submitted themes fall back safely', t => {
  const { directory, protectedStorage, store } = fixture(t);
  assert.equal(store.public().theme, 'light');
  store.save({ theme: 'dark' });
  const reloaded = new SettingsStore(directory, protectedStorage);
  assert.equal(reloaded.public().theme, 'dark');
  reloaded.save({ theme: 'unsupported' });
  assert.equal(reloaded.public().theme, 'dark');
  const saved = JSON.parse(fs.readFileSync(store.file)); saved.theme = { malicious: true };
  fs.writeFileSync(store.file, JSON.stringify(saved));
  assert.equal(new SettingsStore(directory, protectedStorage).public().theme, 'light');
});
