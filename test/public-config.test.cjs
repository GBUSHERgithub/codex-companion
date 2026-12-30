'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
process.env.COMPANION_WORK_DOMAIN = 'work.example.org';
delete process.env.COMPANION_RESTORE_PAC;
const {makePac, normalizeBrowserRoutes} = require('../src/browser-routes.cjs');
const {mergePac} = require('../src/system-pac.cjs');
const {Tunnel} = require('../src/tunnel.cjs');
const {proxyEnvironment} = require('../src/codex.cjs');
const routes = {groups: [], custom: ['example.org']};
const proxy = {protocol: 'http', port: 10808};

test('a protected subdomain takes precedence over a selected parent in both PAC modes', () => {
  const original = 'function FindProxyForURL(url,host){return "PROXY existing.example.org:8080";}';
  for (const [script, expected] of [[makePac(routes, proxy), 'DIRECT'], [mergePac(original, routes, proxy), 'PROXY existing.example.org:8080']]) {
    const route = vm.runInNewContext(script + '\nFindProxyForURL');
    for (const host of ['work.example.org','mail.WORK.example.org.', 'printer.local', 'host.internal','localhost','127.0.0.1'])
      assert.equal(route('', host), expected);
    assert.equal(route('', 'public.example.org'), 'PROXY 127.0.0.1:10808');
  }
  assert.throws(() => normalizeBrowserRoutes({groups: [], custom: ['mail.work.example.org']}));
});
test('child processes keep the configured exclusion', () => {
  assert.ok(proxyEnvironment({}, 'http://127.0.0.1:10808').NO_PROXY.includes('.work.example.org'));
});
test('placeholder VPS fails before SSH client creation', async () => {
  class NeverConnect { constructor(){assert.fail('unexpected SSH client');} }
  await assert.rejects(new Tunnel({ClientClass: NeverConnect}).connect(''), /VPS/);
});
