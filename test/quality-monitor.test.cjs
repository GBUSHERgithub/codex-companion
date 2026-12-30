'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { Quality } = require('../src/quality.cjs');

function route(port = 8000) {
  const requests = [];
  return {
    requests,
    config: { remotePort: port },
    client: { forwardOut(...args) { requests.push(args); } },
  };
}

test('two independent round trips through already connected routes', async t => {
  let mono = 10, count = 0, closed = 0;
  const routes = { main: route(), ai: route(9000) };
  const quality = new Quality({ routes: () => routes, now: () => 5000, monotonic: () => mono, changed: () => count++ });
  t.after(() => quality.stop());
  quality.start();
  quality.start();
  const channel = { destroy() { closed++; } };
  const main = quality.sample('main');
  const ai = quality.sample('ai');
  assert.equal(routes.main.requests.length, 1);
  assert.equal(routes.ai.requests.length, 1);
  assert.deepEqual(routes.main.requests[0].slice(0, 4), ['127.0.0.1', 0, '127.0.0.1', 8000]);
  assert.deepEqual(routes.ai.requests[0].slice(0, 4), ['127.0.0.1', 0, '127.0.0.1', 9000]);
  mono += 33.25;
  routes.ai.requests[0][4](null, channel);
  assert.equal(await ai, 33);
  assert.equal(quality.snapshot().main.ms, null);
  mono += 16;
  routes.main.requests[0][4](null, channel);
  assert.equal(await main, 49);
  assert.equal(count, 2);
  assert.equal(closed, 2);
  assert.deepEqual(quality.snapshot().main.samples, [{at: 5000, ms: 49}]);
  routes.ai = null;
  assert.equal(quality.snapshot().ai.ms, null);
  assert.equal(quality.snapshot().main.ms, 49);
  assert.equal(await quality.sample('ai'), null);
});

test('samples on verification, ignores stale SSH replies and closes channels after stop', async t => {
  const routes = {};
  const quality = new Quality({ routes: () => routes });
  t.after(() => quality.stop());
  quality.start();
  quality.feed({component: 'codex-ssh', event: 'verified'});
  const original = routes.ai = route();
  await Promise.resolve();
  assert.equal(original.requests.length, 1);
  const stale = quality.sample('ai');
  const replacement = routes.ai = route();
  const pending = quality.sample('ai');
  assert.equal(await stale, null);
  let closed = 0;
  const channel = {destroy() { closed++; }};
  original.requests[0][4](null, channel);
  quality.stop();
  assert.equal(await pending, null);
  replacement.requests[0][4](null, channel);
  assert.equal(closed, 2);
  assert.equal(await quality.sample('ai'), null);
  assert.equal(replacement.requests.length, 1);
  assert.deepEqual(quality.snapshot().ai.samples, []);
});

test('channel timeout, refused connection or thrown exception do not report a tunnel outage', async t => {
  const routes = { main: route(), ai: route() };
  routes.ai.client.forwardOut = () => { throw new Error('redacted'); };
  const quality = new Quality({routes: () => routes, timeoutMs: 5});
  t.after(() => quality.stop());
  quality.start();
  const main = quality.sample('main');
  await wait(20);
  assert.equal(await main, null);
  const next = quality.sample('main');
  routes.main.requests[1][4](new Error('refused'));
  assert.equal(await next, null);
  assert.equal(await quality.sample('ai'), null);
  assert.equal(quality.snapshot().main.ms, null);
  assert.equal(quality.snapshot().ai.ms, null);
  assert.deepEqual(quality.snapshot().main.outages, []);
  assert.deepEqual(quality.snapshot().ai.outages, []);
});

test('outages are independent, deduplicated, ended on verification or manual disconnect', () => {
  let now = 100;
  const quality = new Quality({now: () => now});
  quality.feed({component:'ssh', event:'lost'});
  now += 10;
  quality.feed({component:'codex-ssh', event:'lost'});
  quality.feed({component:'ssh', event:'lost'});
  now += 90;
  quality.feed({component:'proxy', event:'verified'});
  assert.deepEqual(quality.snapshot().main.outages, [{at:100, durationMs:100}]);
  assert.deepEqual(quality.snapshot().ai.outages, [{at:110, durationMs:null}]);
  assert.equal(quality.snapshot().events[0].title, 'Связь восстановлена');
  assert.equal(quality.snapshot().events[0].error, false);
  now += 100;
  quality.feed({component:'codex-ssh', event:'manual-disconnect'});
  assert.deepEqual(quality.snapshot().ai.outages, [{at:110, durationMs:190}]);
  now += 86_400_001;
  assert.deepEqual(quality.snapshot().main.outages, []);
  assert.deepEqual(quality.snapshot().ai.outages, []);
});

test('only known labels leave the main process and app launch errors are distinguished', () => {
  const quality = new Quality();
  const fields = {message:'secret', code:'secret', ip:'secret', operation:'secret', credentials:'secret'};
  quality.feed({component:'not-a-component', event:'secret', ...fields});
  quality.feed({component:'connection', event:'failed', tunnelConnected:true, ...fields});
  quality.feed({component:'codex-ssh', event:'failed', ...fields});
  quality.feed({component:'codex-ssh', event:'retry-scheduled', delayMs:3500, ...fields});
  quality.feed({component:'cisco', event:'completed', stage:'connected', ...fields});
  quality.feed({component:'cisco', event:'completed', stage:'connected', ...fields});
  quality.feed({component:'cisco', event:'failed', code:'CISCO_CANCELLED'});
  const data = quality.snapshot();
  assert.equal(JSON.stringify(data).includes('secret'), false);
  assert.deepEqual(data.events.map(x => [x.where, x.error]), [['cisco',false], ['ai',false], ['ai',true], ['main',true]]);
  assert.match(data.events[1].more, /4 с/);
  assert.equal(data.events[3].title, 'Приложение не запущено');
  assert.equal(data.main.outages.length, 0);
});

test('replay spans rotated logs, rejects malformed and old entries and never counts time offline between sessions', t => {
  const dir = fs.mkdtempSync(path.join(__dirname, 'quality-fixture-'));
  const file = path.join(dir, 'test.log');
  t.after(() => {
    for (const p of [file, file + '.1']) if (fs.existsSync(p)) fs.unlinkSync(p);
    fs.rmdirSync(dir);
  });
  const now = 100_000_000;
  const line = (delta, component, event) => JSON.stringify({
    timestamp: new Date(now - delta).toISOString(), component, event, message: 'secret'
  }) + '\n';
  fs.writeFileSync(file + '.1', line(90_000_000, 'discord', 'launch-success') + line(5000, 'ssh', 'lost'));
  fs.writeFileSync(file, '{bad}\n' + line(4000, 'proxy', 'verified') + line(3000, 'codex-ssh', 'lost') +
    line(2000, 'app', 'start') + line(1000, 'codex-ssh', 'verified') + '{"timestamp":');
  const quality = new Quality({file, now: () => now});
  const data = quality.snapshot();
  assert.deepEqual(data.main.outages, [{at: now - 5000, durationMs: 1000}]);
  assert.deepEqual(data.ai.outages, []);
  assert.equal(data.events.length, 5);
  assert.equal(data.events[0].at, now - 1000);
  assert.equal(JSON.stringify(data).includes('secret'), false);
});
