'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { CodexProfileStore } = require('../src/codex-profile.cjs');

const profile = { host: '192.0.2.1', port: 2222, username: 'test', hostKey: 'ab'.repeat(32), prepared: true };
const password = 'fake-password-123';
const crypto = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(value).reverse(),
  decryptString: value => Buffer.from(value).reverse().toString()
};

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const load = (storage = crypto) => new CodexProfileStore(dir, storage);
  return { dir, load, file: path.join(dir, 'codex-server.json') };
}

test('default route and invalid profiles never write to disk', t => {
  const { dir, load } = fixture(t);
  const store = load();
  assert.deepEqual(store.public(), { enabled: false, server: null, hasPassword: false, rememberPassword: false });
  assert.equal(store.reveal(), '');
  assert.throws(() => store.setEnabled(true));
  assert.throws(() => store.setEnabled('false'));
  assert.throws(() => store.setPrepared());
  assert.throws(() => store.remember(password));
  assert.throws(() => store.configure({ ...profile, hostKey: '123' }));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('isolated settings survive restarting, disabling and re-enabling', t => {
  const { dir, load, file } = fixture(t);
  const shared = path.join(dir, 'settings.json');
  fs.writeFileSync(shared, 'untouched');
  const store = load();
  const result = store.configure({ ...profile, password });
  assert.deepEqual(result, { enabled: true, server: { ...profile, prepared: false }, hasPassword: false, rememberPassword: false });
  result.server.host = '192.0.2.70';
  store.remember(password);
  store.setPrepared();
  store.setEnabled(false);
  const loaded = load();
  assert.deepEqual(loaded.public(), { enabled: false, server: profile, hasPassword: true, rememberPassword: true });
  assert.equal(fs.readFileSync(file, 'utf8').includes(password), false);
  loaded.setEnabled(true);
  assert.equal(load().reveal(), password);
  loaded.forget();
  assert.equal(load().reveal(), '');
  assert.equal(load().public().enabled, true);
  assert.equal(fs.readFileSync(shared, 'utf8'), 'untouched');
});

test('a replaced server cannot inherit the old password', t => {
  const { load, file } = fixture(t);
  const store = load();
  store.configure(profile);
  store.remember(password);
  assert.throws(() => store.configure({ ...profile, port: -1 }));
  assert.equal(load().reveal(), password);
  const edited = JSON.parse(fs.readFileSync(file, 'utf8'));
  edited.server.username = 'changed';
  fs.writeFileSync(file, JSON.stringify(edited));
  assert.throws(() => load().reveal(), /Введи его заново/);
  store.configure({ ...profile, host: '192.0.2.2' });
  assert.equal(load().reveal(), '');
  assert.equal(load().public().hasPassword, false);
});

test('invalid file blocks fallback until explicit recovery', t => {
  const { load, file } = fixture(t);
  for (const raw of ['{', '{}', '{"enabled":true,"server":null,"encryptedPassword":null}',
    '{"enabled":false,"server":{},"encryptedPassword":null}', '{"enabled":false,"server":null,"encryptedPassword":"!"}']) {
    fs.writeFileSync(file, raw);
    const broken = load();
    assert.ok(broken.loadError);
    assert.equal(broken.public().enabled, true);
    assert.equal(broken.public().server, null);
    assert.throws(() => broken.forget());
    assert.throws(() => broken.reveal());
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    broken.setEnabled(false);
    assert.equal(broken.loadError, null);
    assert.equal(load().public().enabled, false);
  }
  fs.writeFileSync(file, '{');
  const recovered = load();
  recovered.configure(profile);
  assert.equal(recovered.loadError, null);
  assert.equal(load().public().enabled, true);
});

test('storage failure keeps previous state and hides errors containing sensitive values', t => {
  const { load, file } = fixture(t);
  const store = load();
  store.configure(profile);
  store.remember(password);
  const bad = () => { throw new Error(password); };
  const failing = load({ ...crypto, encryptString: bad, decryptString: bad });
  const redacted = error => !error.message.includes(password);
  assert.throws(() => failing.remember('other'), redacted);
  assert.throws(() => failing.reveal(), redacted);
  assert.throws(() => load({ ...crypto, isEncryptionAvailable: () => false }).remember('other'), redacted);
  assert.equal(load().reveal(), password);
  const before = store.public();
  fs.renameSync(file, file + '.old');
  fs.mkdirSync(file);
  assert.throws(() => store.configure({ ...profile, port: 22 }), /Не удалось сохранить/);
  assert.deepEqual(store.public(), before);
  assert.equal(store.reveal(), password);
  assert.equal(fs.readdirSync(path.dirname(file)).some(name => name.endsWith('.tmp')), false);
});
