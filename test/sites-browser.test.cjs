'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const { once } = require('node:events');
const { defaults } = require('../src/site-rules.cjs');
const { SiteRouter } = require('../src/site-router.cjs');
const os = require('node:os');
const path = require('node:path');

let chromium;
try { ({ chromium } = require('playwright')); } catch {}
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

// These listeners only return their names. None forward any requests.
async function endpoint(t, name) {
  const requests = [];
  const server = http.createServer((req, res) => {
    if (!/^[a-z.-]+\.test:\d+$/.test(req.headers.host || '')) {
      res.writeHead(403, { Connection: 'close' }).end();
      return;
    }
    if (req.url.endsWith('/probe')) requests.push(req.url);
    res.writeHead(200, { 'Content-Type':'text/plain', 'Cache-Control':'no-store', Connection:'close' });
    res.end(name);
  });
  server.on('connect', (_, socket) => socket.destroy());
  server.listen({ host:'127.0.0.1', port:0, exclusive:true });
  await once(server, 'listening');
  const close = async () => {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  };
  t.after(close);
  return { port:server.address().port, requests, close };
}

test('Chrome after Cisco disconnect keeps both VPS, preserves corporate rules and fails closed for a lost VPS', {
  skip: !chromium || !fs.existsSync(chrome) ? 'Requires Playwright and Chrome (CHROME_PATH)' : false,
  timeout: 25000
}, async t => {
  const direct = await endpoint(t, 'direct');
  const corporate = await endpoint(t, 'corporate');
  const ai = await endpoint(t, 'ai');
  const main = await endpoint(t, 'main');
  const rules = defaults();
  for (const id of Object.keys(rules.groups)) rules.groups[id] = 'normal';
  rules.custom = [
    { host:'assistant.test', route:'ai' },
    { host:'video.test', route:'main' },
    { host:'office.video.test', route:'normal' }
  ];
  const original = 'function FindProxyForURL(url, host) {' +
    'if(host==="direct.test") return "DIRECT"; return "PROXY 127.0.0.1:' + corporate.port + '"; }';
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mini-browser-'));
  const previous='https://office.test/auto.pac';
  let current=previous;
  const connection={main:true,ai:true,cisco:'connected'};
  const router=new SiteRouter({dir,ports:{main:main.port,ai:ai.port},connection:()=>connection,
    changed(){},interval:0,os:{
      read:async()=>({url:current,exists:true,manual:false,managed:false}),
      watch:async()=>({stop(){},onExit(){}}),
      replace:async(expected,next)=>{assert.equal(current,expected);current=next;return true;}
    },fetchPac:async()=>original});
  t.after(async()=>{await router.stop();fs.rmSync(dir,{recursive:true,force:true});});
  assert((await router.save({enabled:true,rules})).sites.active);
  connection.cisco='disconnected';
  current=previous;
  router.fetchPac=async()=>{throw Error('VPN offline');};
  const {sites}=await router.refresh(true);
  assert(sites.active && sites.cached && !sites.error);
  assert.match(current,/^http:\/\/127\.0\.0\.1:/);
  // Only this disposable browser process receives the PAC. Direct requests for
  // *.test reach our loopback trap, while all unrelated DNS lookups fail.
  const browser = await chromium.launch({
    executablePath:chrome, headless:true, timeout:10000,
    args:[
      '--proxy-pac-url=' + current,
      '--host-resolver-rules=MAP *.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      '--disable-background-networking', '--disable-component-update', '--disable-quic', '--disable-sync'
    ]
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers:'block' });
  const page = await context.newPage();
  const url = host => 'http://' + host + ':' + direct.port + '/probe';
  const visit = async (host, expected) => {
    const response = await page.goto(url(host), {timeout:4000});
    assert.equal(response.status(), 200);
    assert.equal(await response.text(), expected, host);
  };
  await visit('direct.test', 'direct');
  await visit('assistant.test', 'ai');
  await visit('video.test', 'main');
  await visit('cdn.video.test', 'main');
  await visit('office.video.test', 'corporate');
  await visit('work.test', 'corporate');
  await ai.close();
  // Chrome also navigates the failed tab to its internal error page.
  const failedTab = await context.newPage();
  await assert.rejects(failedTab.goto(url('offline.assistant.test'), {timeout:4000}), /ERR_PROXY_CONNECTION_FAILED|ERR_CONNECTION_REFUSED/);
  await visit('still.video.test', 'main');
  assert.deepEqual(direct.requests, ['/probe']);
  assert.deepEqual(ai.requests, [url('assistant.test')]);
  assert.deepEqual(main.requests, [url('video.test'), url('cdn.video.test'), url('still.video.test')]);
  assert.deepEqual(corporate.requests, [url('office.video.test'), url('work.test')]);
});
