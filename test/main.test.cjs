'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const { Diagnostics } = require('../src/diagnostics.cjs');
const TEST_SERVER = {host: '192.0.2.1', port: 22, username: 'tester', hostKey: '23'.repeat(32), prepared: true};

function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
async function flush() { for (let i = 0; i < 12; i++) await Promise.resolve(); }
function assertOnlyIdlePolling(h) {
  assert.deepEqual([...h.timers.values()].map(t => t.delay).sort((a, b) => a - b), [120, 2000, 7000, 30000]);
  assert.ok([...h.timers.values()].every(t => t.repeat));
}
function guardToken(result, expectedLabel) {
  assert.equal(result.ok, false);
  assert.equal(result.guard?.label, expectedLabel, result.error);
  assert.match(result.guard.token, /^[a-f0-9]{48}$/);
  return result.guard.token;
}

// Exercise the actual main process through IPC with only Electron, network and child processes replaced.
async function harness(overrides = {}) {
  const handlers = new Map(), windows = [], timers = new Map(), shortcuts = new Map(), calls = { connect: [], launch: [], usage: [], verify: 0, stop: 0, open: [], copied: [], external: [], probe: [], prepare: [], ciscoStatus: [], ciscoConnect: [], ciscoDisconnect: [], timeline: [] };
  const defaults = { theme: 'light', showWidget: true, widgetDisplays: { '1': { verticalPosition: .5, pinned: false } }, autoConnect: false, launchAtLogin: false, rememberPassword: true, desktopPath: '', cliPath: '', server: { ...TEST_SERVER } };
  let encryptedPassword = overrides.savedPassword || '', settings = { ...defaults, ...overrides.settings }, timerSequence = 0, tunnel, diagnostics, backendLog;
  class TestDiagnostics extends Diagnostics {
    constructor(directory) { super(directory, { home: 'C:\\Users\\TestUser' }); diagnostics = this; }
    // Keep IPC tests entirely in memory; dedicated diagnostics tests cover real disk writes.
    write(event) { this.recent.push(JSON.stringify(this.sanitize(event))); }
  }
  class Store {
    public() { return { ...settings }; }
    hasPassword() { return !!encryptedPassword; }
    reveal() { return encryptedPassword; }
    save(patch) { settings = { ...settings, ...patch }; }
    replaceServer(profile) { this.forget(); settings.server = { ...profile, prepared: false }; }
    remember(value) { encryptedPassword = value; settings.rememberPassword = true; }
    forget() { encryptedPassword = ''; settings.rememberPassword = false; settings.autoConnect = false; }
  }
  let ciscoProfile = overrides.ciscoProfile || null;
  class MockCiscoStore {
    public() {
      const p = ciscoProfile || {};
      return { server: p.server || '', username: p.username || '', group: p.group || '', cliPath: p.cliPath || '',
        connectBeforeCodex: p.connectBeforeCodex === true, configured: !!(p.password && p.totp), hasPassword: !!p.password, hasTotp: !!p.totp };
    }
    reveal() { return ciscoProfile; }
    save(payload) {
      if (overrides.ciscoSaveError) throw overrides.ciscoSaveError;
      ciscoProfile = { ...ciscoProfile, ...payload, totp: { secret: payload.totpInput || ciscoProfile?.totp?.secret || 'TESTONLY' } };
    }
    forget() { ciscoProfile = null; }
  }
  class MockTunnel extends EventEmitter {
    constructor() { super(); tunnel = this; this.proxyUrl = 'http://127.0.0.1:18899'; }
    async connect(password) { calls.timeline.push('ssh-connect'); calls.connect.push(password); return overrides.connect?.(password); }
    stop() { calls.stop++; }
  }
  class MockWindow extends EventEmitter {
    constructor(options) {
      super(); windows.push(this); this.options = options;
      this.bounds = { x: 0, y: 0, width: options.width, height: options.height };
      this.visible = false; this.topmost = options.alwaysOnTop === true;
      this.webContents = new EventEmitter();
      this.webContents.mainFrame = { url: '' };
      this.webContents.send = () => {};
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.session = { setPermissionRequestHandler() {} };
    }
    isDestroyed() { return this.destroyed === true; }
    destroy() { this.destroyed = true; this.visible = false; }
    loadFile(file) { this.webContents.mainFrame.url = pathToFileURL(file).href; return Promise.resolve(); }
    show() { this.visible = true; } hide() { this.visible = false; } isVisible() { return this.visible; } focus() {}
    getBounds() { return { ...this.bounds }; }
    setBounds(bounds) { this.bounds = { ...this.bounds, ...bounds }; }
    setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; }
    setIgnoreMouseEvents() {} setAlwaysOnTop(value) { this.topmost = value; }
    showInactive() { this.visible = true; } setVisibleOnAllWorkspaces() {}
  }
  class MockTray extends EventEmitter { setToolTip() {} setContextMenu(items) { calls.tray = items; } }
  const app = Object.assign(new EventEmitter(), {
    setName() {}, setAppUserModelId() {}, setPath(key, value) { assert.equal(path.basename(value), 'Companion Mini Public'); }, getVersion: () => 'test', requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(), getPath: () => overrides.directory || path.resolve(__dirname, '../unused-test-settings'), setLoginItemSettings() {}, quit() { this.emit('before-quit'); this.emit('will-quit'); }
  });
  const screen = Object.assign(new EventEmitter(), { getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getDisplayNearestPoint: () => ({ workArea: overrides.workArea || { x: 0, y: 0, width: 1200, height: 800 } }) });
  screen.getAllDisplays = () => [{ id: 1, bounds: overrides.workArea || { x: 0, y: 0, width: 1200, height: 800 }, workArea: overrides.workArea || { x: 0, y: 0, width: 1200, height: 800 } }];
  const electron = { app, BrowserWindow: MockWindow, Tray: MockTray, Menu: { buildFromTemplate: x => x, setApplicationMenu() {} },
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) }, safeStorage: {isEncryptionAvailable: () => true, encryptString: x => Buffer.from(x), decryptString: x => x.toString()}, screen,
    dialog: { showErrorBox() {}, showOpenDialog: async () => ({ canceled: true }),
      showMessageBox: async options => {
        (calls.prompts ||= []).push(options);
        return { response: overrides.confirmTray ? 1 : 0 };
      } }, powerMonitor: new EventEmitter(),
    shell: { openExternal: async url => { calls.external.push(url); if (overrides.external) await overrides.external(url); }, openPath: async file => { calls.open.push(file); return overrides.open ? overrides.open(file) : ''; } },
    clipboard: { writeText: text => { if (overrides.copy) overrides.copy(text); calls.copied.push(text); } },
    globalShortcut: { register(key, callback) { if (overrides.shortcutUnavailable) return false; shortcuts.set(key, callback); return true; }, unregisterAll() { shortcuts.clear(); } } };
  const codex = {
    runningWithProxy: async (executable, url) => {
      calls.running = { executable, url };
      return url === overrides.runningProxy;
    },
    discoverCodex: async () => overrides.discover ? overrides.discover() : ({ desktopPath: 'C:\\Test\\ChatGPT.exe', cliPath: 'C:\\Test\\codex.exe' }),
    launchCodex: async options => { calls.timeline.push('codex-launch'); calls.launch.push(options); return overrides.launch ? overrides.launch(options) : { restarted: true }; },
    readUsage: async options => { calls.usage.push(options); return overrides.usage ? overrides.usage(options) : { buckets: [{ id: 'codex', primary: { remaining: 73 } }] }; }
  };
  const directory = path.resolve(__dirname, '../src');
  const schedule = (fn, delay, repeat) => { const id = ++timerSequence; timers.set(id, { fn, delay, repeat }); return id; };
  const context = {
    require(name) {
      if (name === 'electron') return electron;
      if (name === 'node:fs') return {mkdirSync(){}};
      if (name === './vscode.cjs') return {findVSCode:async()=> 'code',launchVSCode:async o=>{calls.vscode=o;return {pid:1}}};
      if (name === './discord.cjs') return {findDiscord:async()=> 'discord',launchDiscord:async o=>{calls.discord=o;return {pid:1}}};
      if (name === './voice.cjs') return { Voice:class {get value(){return overrides.voice;} stop(){} watch(cb){calls.voice=cb;} async checkService(){} } };
      if (name === './codex-profile.cjs') return require('../src/codex-profile.cjs');
      if (name === './codex-route.cjs') {
        const {CodexRoute}=require('../src/codex-route.cjs');
        return {CodexRoute:class extends CodexRoute {
          constructor(opts){
            const dedicated = calls.separate = new EventEmitter();
            Object.defineProperty(dedicated,'proxyUrl',{get(){return 'http://127.0.0.1:'+dedicated.config.localPort;}});
            dedicated.stop=()=>{dedicated.open=false;};
            dedicated.connect=async pass=>{dedicated.last=pass;dedicated.open=true;};
            super({...opts, tunnel:dedicated, verify:async url=>{calls.separateVerify=url;if(overrides.failDedicated) throw new Error('test failure');},
              prepare:async o=>{calls.separatePrepare=o;}});
          }
        }};
      }
      if (name === './mini.cjs') return require('../src/mini.cjs');
      if (name === './copilot.cjs') return {createCopilot:()=>({
        inspect: async ({proxy})=>{calls.inspected=proxy;return overrides.copilot || {state:'closed',identity:''};},
        open: async options=>{(calls.copilot ||= []).push(options);return {ok:true};}
      })};
      if (name === './site-router.cjs') {
        const {SiteRouter}=require('../src/site-router.cjs');
        return {SiteRouter:class extends SiteRouter {
          constructor(options) {
            super({...options, interval:0, os:{read:async()=>{throw Error('Windows access forbidden in tests');}}});
          }
        }};
      }
      if (name === './quality.cjs') return require('../src/quality.cjs');
      if (name === './app-status.cjs') return { appStatus: async options => {
        (calls.checks ||= []).push(options);
        return overrides.apps || {};
      } };
      if (name === './settings.cjs') return { SettingsStore: Store };
      if (name === './cisco-store.cjs') return { CiscoStore: MockCiscoStore };
      if (name === './cisco.cjs') return { createCiscoBackend: () => ({
        status: async options => { calls.ciscoStatus.push(options); return overrides.ciscoStatus ? overrides.ciscoStatus(options) : { status: 'disconnected' }; },
        connect: async options => { calls.timeline.push('cisco-connect'); calls.ciscoConnect.push(options); return overrides.ciscoConnect ? overrides.ciscoConnect(options) : { status: 'connected', alreadyConnected: false }; },
        disconnect: async options => { calls.ciscoDisconnect.push(options); return overrides.ciscoDisconnect ? overrides.ciscoDisconnect(options) : { status: 'disconnected' }; },
        toggle: async options => {
          calls.ciscoStatus.push(options);
          const actual = overrides.ciscoStatus ? await overrides.ciscoStatus(options) : { status: 'disconnected' };
          if (actual.status === 'connected') { calls.ciscoDisconnect.push(options); return overrides.ciscoDisconnect ? overrides.ciscoDisconnect(options) : { status: 'disconnected' }; }
          calls.timeline.push('cisco-connect'); calls.ciscoConnect.push(options);
          return overrides.ciscoConnect ? overrides.ciscoConnect(options) : { status: 'connected', alreadyConnected: false };
        }
      }) };
      if (name === './tunnel.cjs') return { SERVER: require('../src/tunnel.cjs').SERVER, Tunnel: MockTunnel, verifyProxy: async () => { calls.verify++; return overrides.verify ? overrides.verify() : '192.0.2.1'; } };
      if (name === './codex.cjs') return { createBackend: ({ log }) => { backendLog = log; return codex; } };
      if (name === './server-profile.cjs') return require('../src/server-profile.cjs');
      if (name === './provision.cjs') return {
        probeHost: async options => { calls.probe.push(options); return overrides.probe ? overrides.probe(options) : { hostKey: 'ab'.repeat(32) }; },
        prepareServer: async options => { calls.prepare.push(options); return overrides.prepare ? overrides.prepare(options) : { reused: false }; }
      };
      if (name === './notch.cjs') return require('../src/notch.cjs');
      if (name === './tasks.cjs') return { TasksCatalog: class { async read() { return overrides.tasks ? overrides.tasks() : []; } } };
      if (name === './diagnostics.cjs') return { Diagnostics: TestDiagnostics };
      if(!name.startsWith('node:')) throw new Error('Unexpected import '+name); return require(name);
    },
    __dirname: directory, process: { platform: 'win32', argv: ['test', ...(overrides.argv || [])], execPath: 'C:\\Test\\Companion.exe' },
    Date: class extends Date { static now() { return overrides.now ? overrides.now() : Date.now(); } },
    AbortController, setTimeout: (fn, delay) => schedule(fn, delay, false), clearTimeout: id => timers.delete(id),
    setInterval: (fn, delay) => schedule(fn, delay, true), clearInterval: id => timers.delete(id)
  };
  vm.runInNewContext(fs.readFileSync(path.join(directory, 'main.cjs'), 'utf8'), context, { filename: 'main.cjs' });
  await flush();
  assert.ok(handlers.has('companion:action'), diagnostics.recent.find(x=>x.includes('startup-failed')) || 'Electron app initialized');
  const event = () => ({ sender: windows[0].webContents, senderFrame: windows[0].webContents.mainFrame });
  return {
    app, tunnel, calls, timers, handlers, shortcuts, event, diagnostics, windows, screen, logBackend: value => backendLog(value),
    state: () => handlers.get('companion:get-state')(event()),
    action: (name, payload) => handlers.get('companion:action')(event(), name, payload),
    runRetry: async () => { const entry = [...timers.entries()].find(([, timer]) => !timer.repeat); assert.ok(entry, 'reconnect scheduled'); timers.delete(entry[0]); entry[1].fn(); await flush(); }
  };
}

test('tray reopening requests fresh frames and state without reloading or touching either tunnel', async () => {
  const h=await harness({argv:['--background']});
  const [win,...widgets]=h.windows;
  let frames=0, renders=0, focus=0, reloads=0, minimized=false;
  const throttling=[];
  win.show=()=>{ if(!win.visible) { win.visible=true; win.emit('show'); } };
  win.hide=()=>{ win.visible=false; win.emit('hide'); };
  win.isMinimized=()=>minimized;
  win.restore=()=>{ minimized=false; win.emit('restore'); };
  win.focus=()=>focus++;
  win.webContents.invalidate=()=>frames++;
  win.webContents.setBackgroundThrottling=value=>throttling.push(value);
  win.webContents.reload=()=>reloads++;
  win.webContents.send=(name,state)=>{
    if(name==='companion:state'){ assert.ok(state.sites); renders++; }
  };
  for(const widget of widgets) widget.webContents.invalidate=()=>assert.fail('Widget must remain independent');
  const tray=()=>h.calls.tray[0].click();
  const timers=()=>[...h.timers.values()].filter(t=>!t.repeat&&t.delay===200);
  const stops=h.calls.stop;
  tray();
  assert.equal(focus,1);
  assert.equal(frames,1);
  assert.equal(renders,1);
  assert.deepEqual(throttling,[false]);
  await h.action('hide');
  assert.equal(win.visible,false);
  assert.equal(timers().length,0);
  assert.deepEqual(throttling,[false,true]);
  const previous=renders;
  tray();
  tray();
  assert(renders>previous);
  assert.equal(timers().length,1);
  const before=frames;
  await h.runRetry();
  assert.equal(frames,before+1);
  assert.equal(throttling.at(-1),true);
  minimized=true; win.emit('minimize');
  tray();
  assert(!minimized);
  assert.equal(timers().length,1);
  minimized=true; win.emit('minimize');
  assert.equal(timers().length,0);
  assert.equal(reloads,0);
  assert.equal(h.calls.stop,stops);
  assert.equal(h.calls.connect.length,0);
  minimized=false;win.emit('restore');
  h.app.quit();
  assert.equal(h.timers.size,0);
  assert.equal(throttling.at(-1),true);
});

test('a confirmed renderer crash is recovered only when the user opens the window', async () => {
  const h=await harness({argv:['--background']});
  const win=h.windows[0], web=win.webContents;
  let loading=false, reloads=0;
  web.isCrashed=()=>true;
  web.isLoading=()=>loading;
  web.reload=()=>{loading=true;reloads++;};
  web.emit('render-process-gone',{}, {reason:'crashed',exitCode:1});
  assert.equal(reloads,0);
  win.emit('show');
  win.emit('restore');
  assert.equal(reloads,1);
  assert.equal(h.calls.connect.length,0);
  h.app.quit();
});

test('connect verifies the tunnel, restarts Codex and reads actual usage; no password reaches state', async () => {
  const h = await harness();
  await h.action('connect', { password: 'test-only-password', remember: true }); await flush();
  assert.equal(h.state().connection, 'connected'); assert.match(h.state().statusText, /перезапущен/);
  assert.equal(h.calls.verify, 1); assert.equal(h.calls.launch.length, 1); assert.equal(h.calls.usage.length, 1);
  assert.equal(h.state().usage.status, 'ready'); assert.equal(h.state().hasPassword, true);
  assert.ok(!JSON.stringify(h.state()).includes('test-only-password'));
  await h.action('disconnect');
  assert.equal(h.state().connection, 'disconnected'); assert.equal(h.state().usage.status, 'stale');
  assertOnlyIdlePolling(h); h.app.quit();
});

test('disconnect during pending SSH authentication prevents verification and launch', async () => {
  const pending = deferred(), h = await harness({ connect: () => pending.promise });
  const connecting = h.action('connect', { password: 'test-only-password' }); await flush();
  await h.action('disconnect'); pending.resolve(); await connecting;
  assert.equal(h.state().connection, 'disconnected'); assert.equal(h.calls.verify, 0); assert.equal(h.calls.launch.length, 0);
  h.app.quit();
});

test('disconnect during launch propagates cancellation and late completion cannot overwrite disconnected state', async () => {
  const pending = deferred(), h = await harness({ launch: () => pending.promise });
  const connecting = h.action('connect', { password: 'test-only-password' }); await flush();
  assert.equal(h.calls.launch.length, 1); const { signal } = h.calls.launch[0]; assert.ok(signal);
  await h.action('disconnect'); assert.equal(signal.aborted, true);
  assert.equal(h.state().usage.status, 'empty');
  pending.resolve({ restarted: true }); await connecting;
  assert.equal(h.state().connection, 'disconnected'); assert.equal(h.calls.usage.length, 0); h.app.quit();
});

test('disconnect aborts in-flight usage and ignores late results', async () => {
  const pending = deferred(), h = await harness({ usage: () => pending.promise });
  await h.action('connect', { password: 'test-only-password' }); await flush();
  assert.equal(h.calls.usage.length, 1); const { signal } = h.calls.usage[0]; assert.ok(signal);
  await h.action('disconnect'); assert.equal(signal.aborted, true);
  pending.resolve({ buckets: [{ id: 'late-result' }] }); await flush();
  assert.equal(h.state().connection, 'disconnected'); assert.equal(h.state().usage.data, null); h.app.quit();
});

test('lost connection retries the tunnel without restarting Codex and manual disconnect cancels retry', async () => {
  const h = await harness(); await h.action('connect', { password: 'test-only-password' }); await flush();
  h.tunnel.emit('lost', new Error('test loss')); assert.equal(h.state().connection, 'reconnecting');
  await h.runRetry(); assert.equal(h.state().connection, 'connected');
  assert.equal(h.calls.connect.length, 2); assert.equal(h.calls.launch.length, 1);
  h.tunnel.emit('lost', new Error('second loss')); await h.action('disconnect');
  assert.equal([...h.timers.values()].filter(x => !x.repeat).length, 0); h.app.quit();
});

test('IPC rejects unrelated windows and automatic connection without a saved password', async () => {
  const h = await harness();
  const invalid = { sender: {}, senderFrame: { url: 'https://example.invalid' } };
  await assert.rejects(h.handlers.get('companion:action')(invalid, 'connect', { password: 'test-only-password' }), /Недопустимый источник/);
  const result = await h.action('saveSettings', { autoConnect: true });
  assert.equal(result.ok, false); assert.equal(h.state().settings.autoConnect, false); assert.equal(h.calls.connect.length, 0);
  h.app.quit();
});

test('authentication failure returns ok:false and does not mark the password as saved', async () => {
  const h = await harness({ connect: async () => { throw new Error('Сервер не принял пароль.'); } });
  const result = await h.action('connect', { password: 'test-only-invalid-password', remember: true });
  assert.equal(result.ok, false); assert.match(result.error, /не принял пароль/);
  assert.equal(h.state().hasPassword, false); assert.equal(h.state().connection, 'error');
  assert.equal(h.calls.launch.length, 0); assertOnlyIdlePolling(h); h.app.quit();
});

test('a new password is authenticated before replacing the saved one, even while connected', async () => {
  const h = await harness({ connect: async password => { if (password === 'test-only-invalid-password') throw new Error('Сервер не принял пароль.'); } });
  await h.action('connect', { password: 'test-only-valid-password', remember: true }); await flush();
  const result = await h.action('connect', { password: 'test-only-invalid-password', remember: true });
  assert.equal(result.ok, false); assert.equal(h.calls.connect.length, 2);
  await h.action('disconnect');
  await h.action('connect', { remember: true }); await flush();
  assert.equal(h.calls.connect.at(-1), 'test-only-valid-password'); assert.equal(h.state().connection, 'connected'); h.app.quit();
});

test('automatic reconnection stops after five failed attempts', async () => {
  let fail = false;
  const h = await harness({ connect: async () => { if (fail) throw new Error('test offline'); } });
  await h.action('connect', { password: 'test-only-password' }); await flush(); fail = true;
  h.tunnel.emit('lost', new Error('test loss'));
  for (let i = 0; i < 5; i++) await h.runRetry();
  assert.equal(h.calls.connect.length, 6); assert.equal(h.state().connection, 'error');
  assert.equal([...h.timers.values()].filter(x => !x.repeat).length, 0); h.app.quit();
});

test('quick reconnect starts a new usage request and an older completion cannot release its busy flag', async () => {
  const oldRequest = deferred(), newRequest = deferred(); let request = 0;
  const h = await harness({ usage: () => ++request === 1 ? oldRequest.promise : newRequest.promise });
  await h.action('connect', { password: 'test-only-password', remember: true }); await flush();
  await h.action('disconnect'); assert.equal(h.state().usage.status, 'empty');
  await h.action('connect', { remember: true }); await flush();
  assert.equal(h.calls.usage.length, 2); assert.equal(h.state().usage.status, 'loading');
  oldRequest.resolve({ buckets: [{ id: 'stale' }] }); await flush();
  assert.equal(h.state().usage.data, null);
  await h.action('refresh'); assert.equal(h.calls.usage.length, 2);
  newRequest.resolve({ buckets: [{ id: 'current' }] }); await flush();
  assert.equal(h.state().usage.data.buckets[0].id, 'current'); assert.equal(h.state().usage.status, 'ready'); h.app.quit();
});

function processFailure() {
  return Object.assign(new Error('Не удалось прочитать процессы (process-snapshot; PROCESS_FAILED).'), { code: 'PROCESS_FAILED', stage: 'process-snapshot' });
}

test('copy diagnostics preserves the failed stage and code without exposing credentials to clipboard', async () => {
  const h = await harness({ launch: async () => { throw processFailure(); } });
  const password = 'ipc-test-only-password'; await h.action('connect', { password, remember: true });
  const original = h.state().error;
  h.logBackend({ component: 'codex', stage: 'process-snapshot', event: 'failed', code: 'PROCESS_FAILED',
    stderr: `details ${password}\nAuthorization: Bearer ipc-fixture-token\nhttps://example.invalid/callback?state=ipc-query-secret`,
    metadata: { password: 'ipc-nested-password' } });
  const result = await h.action('copyDiagnostics');
  assert.equal(result.ok, true); assert.equal(h.calls.copied.length, 1); assert.equal(h.state().error, original);
  const copied = h.calls.copied[0]; assert.match(copied, /process-snapshot/); assert.match(copied, /PROCESS_FAILED/);
  for (const secret of [password, 'ipc-fixture-token', 'ipc-query-secret', 'ipc-nested-password']) assert.ok(!copied.includes(secret));
  h.app.quit();
});

test('open logs opens only the generated log path, and failed fallback retains the original app error', async () => {
  const h = await harness({ launch: async () => { throw processFailure(); }, open: async () => 'No default app for fixture' });
  await h.action('connect', { password: 'ipc-test-only-password' }); const original = h.state().error;
  const result = await h.action('openLogs', { path: 'https://example.invalid/ignored-payload' });
  assert.equal(result.ok, false); assert.equal(h.state().error, original);
  assert.deepEqual(h.calls.open, [h.diagnostics.file, h.diagnostics.directory]); h.app.quit();
});

test('a shell exception while opening logs does not replace the error being diagnosed', async () => {
  const h = await harness({ launch: async () => { throw processFailure(); }, open: async () => { throw new Error('fixture shell failure'); } });
  await h.action('connect', { password: 'ipc-test-only-password' }); const original = h.state().error;
  const result = await h.action('openLogs');
  assert.equal(result.ok, false); assert.equal(h.state().error, original);
  assert.ok(!result.error.includes('fixture shell failure')); h.app.quit();
});

test('a clipboard exception does not replace the original error or expose raw system diagnostics', async () => {
  const h = await harness({ launch: async () => { throw processFailure(); }, copy: () => { throw new Error('fixture clipboard failure'); } });
  await h.action('connect', { password: 'ipc-test-only-password' }); const original = h.state().error;
  const result = await h.action('copyDiagnostics');
  assert.equal(result.ok, false); assert.equal(h.state().error, original); assert.equal(h.calls.copied.length, 0);
  assert.ok(!result.error.includes('fixture clipboard failure')); h.app.quit();
});

test('only panel IPC may pin a notch and disabling panels hides both windows', async () => {
  const h = await harness(); const panel = h.windows[1];
  const event = { sender: panel.webContents, senderFrame: panel.webContents.mainFrame };
  const snapshot = () => h.handlers.get('companion:get-state')(event);
  panel.emit('ready-to-show');
  // Since 0.3.3 Windows keeps a fixed window and changes its hit region.
  assert.equal(panel.getBounds().width, process.platform === 'win32' ? 56 : 8);
  assert.equal(snapshot().widgetRole, 'notch');
  const result = await h.handlers.get('companion:action')(event, 'toggleWidgetPinned', {});
  assert.equal(result.ok, true); assert.equal(snapshot().widgetPinned, true);
  assert.equal(panel.getBounds().width, process.platform === 'win32' ? 56 : 36); assert.equal(panel.options.focusable, false);
  assert.equal(h.state().settings.widgetDisplays['1'].pinned, true);
  await h.action('saveSettings', { showWidget: false });
  assert.equal(panel.visible, false); assert.equal(h.windows[2].visible, false);
  panel.emit('ready-to-show'); assert.equal(panel.visible, false);
  h.app.quit(); assert.equal(h.timers.size, 0);
});

test('task links only open current known IDs while connected and errors do not replace connection state', async () => {
  const id = '01a06929-86ec-7531-a802-b37271cbd844';
  const h = await harness({ tasks: async () => [{ id, title: 'test task', updatedAt: 1 }] });
  assert.equal((await h.action('openTask', { id })).ok, false);
  const payload = { password: 'test-only-password' };
  const approval = guardToken(await h.action('connect', payload), 'Перезапустить');
  assert.equal(h.calls.connect.length, 0);
  assert.equal((await h.action('connect', { ...payload, approval })).ok, true); await flush();
  assert.equal((await h.action('openTask', { id: 'https://example.invalid' })).ok, false);
  assert.equal((await h.action('openTask', { id: '01a06929-86ec-7531-a802-b37271cbd845' })).ok, false);
  assert.equal((await h.action('openTask', { id })).ok, true);
  assert.deepEqual(h.calls.external, ['codex://threads/' + id]);
  assert.equal(h.calls.launch.length, 1, 'Opening a task never restarts a running Codex');
  h.app.quit();
});

test('temporary task catalog failures preserve the last list marked stale', async () => {
  let fails = false;
  const h = await harness({ tasks: async () => { if (fails) throw new Error('private db path'); return [{ id: 'test', title: 'test', updatedAt: 1 }]; } });
  assert.equal(h.state().tasks.status, 'ready'); fails = true;
  const timer = [...h.timers.values()].find(t => t.delay === 2000);
  await timer.fn(); await flush();
  assert.equal(h.state().tasks.status, 'stale'); assert.equal(h.state().tasks.items.length, 1);
  assert.ok(!JSON.stringify(h.state()).includes('private')); h.app.quit();
});

const newAddress = { host: '192.0.2.42', port: 2222, username: 'admin' };
async function trustNewServer(h) {
  const probe = await h.action('probeServer', newAddress);
  assert.equal(probe.ok, true);
  assert.equal((await h.action('configureServer', { challenge: probe.challenge })).ok, true);
  return probe;
}
test('server probe requires metadata only and trust binds the observed key to the original exact address', async () => {
  const h = await harness();
  assert.equal((await h.action('probeServer', { ...newAddress, password: 'must-not-send' })).ok, false);
  assert.equal(h.calls.probe.length, 0);
  const probe = await h.action('probeServer', newAddress);
  assert.match(probe.fingerprint, /^SHA256:/); assert.equal(h.calls.probe.length, 1);
  assert.equal('password' in h.calls.probe[0], false);
  assert.equal(h.state().settings.server.host, TEST_SERVER.host);
  assert.equal((await h.action('configureServer', { challenge: 'forged' })).ok, false);
  assert.equal((await h.action('configureServer', { challenge: probe.challenge, host: '203.0.113.9', hostKey: 'cd'.repeat(32) })).ok, true);
  assert.equal(h.state().settings.server.host, newAddress.host);
  assert.equal(h.tunnel.hostKey, 'ab'.repeat(32)); assert.equal(h.tunnel.config.port, 2222);
  assert.equal((await h.action('configureServer', { challenge: probe.challenge })).ok, false, 'One-use confirmation');
  h.app.quit();
});
test('new profile forgets the previous password and prepares before any tunnel or Codex launch', async () => {
  const order = [];
  const h = await harness({ prepare: async () => order.push('prepare'), connect: async () => order.push('connect') });
  await h.action('connect', { password: 'old-host-secret', remember: true });
  assert.equal(h.calls.prepare.length, 0, 'Existing migrated server is ready');
  await trustNewServer(h); assert.equal(h.state().hasPassword, false);
  assert.equal((await h.action('connect')).ok, false, 'Old in-memory password must also be forgotten');
  const result = await h.action('connect', { password: 'new-host-secret', remember: true });
  assert.equal(result.ok, true); assert.equal(order.slice(-2).join(','), 'prepare,connect');
  assert.equal(h.calls.prepare[0].server.host, newAddress.host);
  assert.equal(h.calls.prepare[0].hostKey, 'ab'.repeat(32));
  assert.equal(h.state().settings.server.prepared, true);
  assert.ok(!JSON.stringify(h.state()).includes('host-secret'));
  await h.action('disconnect'); await h.action('connect');
  assert.equal(h.calls.prepare.length, 1, 'Prepared server reconnects without installing again'); h.app.quit();
});
test('preparation failure and cancellation prevent tunnel launch and preserve an unprepared profile', async () => {
  const h = await harness({ prepare: async () => { throw Object.assign(new Error('Неподдерживаемая ОС.'), { code: 'UNSUPPORTED_OS' }); } });
  await trustNewServer(h);
  assert.equal((await h.action('connect', { password: 'fixture-password' })).ok, false);
  assert.equal(h.calls.connect.length, 0); assert.equal(h.calls.launch.length, 0);
  assert.equal(h.state().settings.server.prepared, false); h.app.quit();
  const pending = deferred();
  const second = await harness({ prepare: () => pending.promise }); await trustNewServer(second);
  const connecting = second.action('connect', { password: 'fixture-password' }); await flush();
  await second.action('disconnect'); assert.equal(second.calls.prepare[0].signal.aborted, true);
  pending.resolve({ reused: false }); await connecting;
  assert.equal(second.calls.connect.length, 0); assert.equal(second.state().settings.server.prepared, false); second.app.quit();
});
test('a later probe cancels the old result and a busy connect cannot switch server identity', async () => {
  const pending = deferred(); let attempt = 0;
  const h = await harness({ probe: () => ++attempt === 1 ? pending.promise : { hostKey: 'cd'.repeat(32) } });
  const first = h.action('probeServer', newAddress); await flush();
  const latest = await h.action('probeServer', { ...newAddress, port: 2223 });
  pending.resolve({ hostKey: 'ab'.repeat(32) }); assert.equal((await first).ok, false);
  assert.equal(h.calls.probe[0].signal.aborted, true);
  await h.action('configureServer', { challenge: latest.challenge }); assert.equal(h.tunnel.config.port, 2223); h.app.quit();
  const wait = deferred(), busy = await harness({ connect: () => wait.promise });
  const proof = await busy.action('probeServer', newAddress);
  const connect = busy.action('connect', { password: 'fixture-password' }); await flush();
  assert.equal((await busy.action('configureServer', { challenge: proof.challenge })).ok, false);
  assert.equal(busy.state().settings.server.host, TEST_SERVER.host);
  await busy.action('disconnect'); wait.resolve(); await connect; busy.app.quit();
});

test('disconnect cancels a pending key probe and invalidates previously observed confirmation', async () => {
  const pending = deferred(), h = await harness({ probe: () => pending.promise });
  const probe = h.action('probeServer', newAddress); await flush();
  await h.action('disconnect'); assert.equal(h.calls.probe[0].signal.aborted, true);
  pending.resolve({ hostKey: 'ab'.repeat(32) }); assert.equal((await probe).ok, false); h.app.quit();
  const second = await harness();
  const observed = await second.action('probeServer', newAddress);
  await second.action('disconnect');
  assert.equal((await second.action('configureServer', { challenge: observed.challenge })).ok, false);
  assert.equal(second.state().settings.server.host, TEST_SERVER.host); second.app.quit();
});
test('observed host key expires after five minutes and invalid addresses never reach SSH', async () => {
  let now = 1000; const h = await harness({ now: () => now });
  for (const invalid of [{ host: 'http://host.invalid' }, { port: 0 }, { username: 'root;bad' }, { host: 'example.invalid' }]) {
    assert.equal((await h.action('probeServer', { ...newAddress, ...invalid })).ok, false);
  }
  assert.equal(h.calls.probe.length, 0);
  const observed = await h.action('probeServer', newAddress); now += 300001;
  assert.equal((await h.action('configureServer', { challenge: observed.challenge })).ok, false);
  assert.equal(h.state().settings.server.host, TEST_SERVER.host); h.app.quit();
});

const ciscoFixture = { server: 'vpn.example.test', username: 'fixture-user', group: '', cliPath: '', password: 'cisco-fixture-password',
  totp: { secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', digits: 6, period: 30, algorithm: 'SHA1' }, connectBeforeCodex: true };
test('Cisco before Codex runs in order and neither Cisco secret is exposed in public state', async () => {
  const h = await harness({ ciscoProfile: ciscoFixture });
  const result = await h.action('connect', { password: 'vps-fixture-password' }); await flush();
  assert.equal(result.ok, true);
  assert.deepEqual(h.calls.timeline, ['cisco-connect', 'ssh-connect', 'codex-launch']);
  assert.equal(h.state().cisco.status, 'connected');
  for (const secret of [ciscoFixture.password, ciscoFixture.totp.secret, 'vps-fixture-password']) assert.ok(!JSON.stringify(h.state()).includes(secret));
  h.app.quit(); assert.equal(h.calls.ciscoDisconnect.length, 0, 'Quitting the companion must leave corporate VPN alone');
});
test('Cisco failure prevents VPS connection and Codex launch; standalone error leaves existing proxy error unchanged', async () => {
  const h = await harness({ ciscoProfile: ciscoFixture, ciscoConnect: async () => { throw Object.assign(new Error('Cisco отказал во входе.'), { code: 'CISCO_AUTH_FAILED' }); } });
  assert.equal((await h.action('connect', { password: 'vps-fixture-password' })).ok, false);
  assert.equal(h.calls.connect.length, 0); assert.equal(h.calls.launch.length, 0);
  const original = h.state().error;
  assert.equal((await h.action('connectCisco')).ok, false); assert.equal(h.state().error, original);
  h.app.quit();
});
test('cancel combined Cisco login aborts it and late success cannot start the proxy', async () => {
  const pending = deferred(), h = await harness({ ciscoProfile: ciscoFixture, ciscoConnect: () => pending.promise });
  const connecting = h.action('connect', { password: 'vps-fixture-password' }); await flush();
  assert.equal(h.state().cisco.busy, true);
  await h.action('cancelCisco'); assert.equal(h.calls.ciscoConnect[0].signal.aborted, true);
  pending.resolve({ status: 'connected' }); await connecting;
  assert.equal(h.calls.connect.length, 0); assert.equal(h.calls.launch.length, 0);
  assert.equal(h.state().connection, 'disconnected'); assert.equal(h.calls.ciscoDisconnect.length, 0);
  h.app.quit();
});
test('standalone Cisco cancellation rejects overlapping profile edits and never dispatches disconnect', async () => {
  const pending = deferred(), h = await harness({ ciscoProfile: ciscoFixture, ciscoConnect: () => pending.promise });
  const connecting = h.action('connectCisco'); await flush();
  assert.equal((await h.action('saveCisco', ciscoFixture)).ok, false);
  assert.equal((await h.action('forgetCisco')).ok, false);
  assert.equal((await h.action('disconnectCisco')).ok, false);
  await h.action('cancelCisco'); pending.resolve({ status: 'connected' }); await connecting;
  assert.equal(h.calls.ciscoDisconnect.length, 0); assert.equal(h.state().cisco.busy, false);
  await h.action('forgetCisco'); assert.equal(h.state().cisco.configured, false);
  assert.equal((await h.action('disconnectCisco')).ok, true, 'Disconnect needs no saved credentials');
  h.app.quit();
});
test('stale status cannot overwrite a new Cisco connection and proxy retries wait for its completion', async () => {
  const boot = deferred(), cisco = deferred();
  const h = await harness({ ciscoProfile: { ...ciscoFixture, connectBeforeCodex: false }, ciscoStatus: () => boot.promise, ciscoConnect: () => cisco.promise });
  await h.action('connect', { password: 'vps-fixture-password' }); await flush();
  const connecting = h.action('connectCisco'); await flush();
  boot.resolve({ status: 'disconnected' }); await flush(); assert.equal(h.state().cisco.status, 'connecting');
  h.tunnel.emit('lost', new Error('fixture route change'));
  await h.runRetry(); assert.equal(h.calls.connect.length, 1);
  cisco.resolve({ status: 'connected' }); await connecting;
  await h.runRetry(); await h.runRetry();
  assert.equal(h.calls.connect.length, 2); assert.equal(h.calls.ciscoConnect.length, 1);
  assert.equal(h.calls.launch.length, 1, 'Restoring proxy after Cisco routing changes never restarts Codex'); h.app.quit();
});
test('theme is saved through the existing settings IPC and invalid theme values are ignored', async () => {
  const h = await harness();
  await h.action('saveSettings', { theme: 'dark' }); assert.equal(h.state().settings.theme, 'dark');
  await h.action('saveSettings', { theme: 'invalid' }); assert.equal(h.state().settings.theme, 'dark');
  h.app.quit();
});


for (const priorFailures of [0, 4]) test(`an already scheduled SSH retry survives Cisco login after ${priorFailures} failed attempts`, async () => {
  const cisco = deferred(); let connections = 0;
  const h = await harness({ ciscoProfile: { ...ciscoFixture, connectBeforeCodex: false },
    ciscoConnect: () => cisco.promise,
    connect: async () => { if (++connections > 1 && connections <= priorFailures + 1) throw new Error('fixture temporarily unavailable'); } });
  await h.action('connect', { password: 'vps-fixture-password' });
  h.tunnel.emit('lost', new Error('fixture outage'));
  for (let i = 0; i < priorFailures; i++) await h.runRetry();
  const attempts = h.diagnostics.recent.map(JSON.parse).filter(row => row.event === 'retry-scheduled').length;
  assert.equal(attempts, priorFailures + 1);
  const connecting = h.action('connectCisco'); await flush();
  await h.runRetry(); await h.runRetry();
  assert.equal(connections, priorFailures + 1, 'Busy polling must not consume another attempt');
  assert.equal(h.diagnostics.recent.map(JSON.parse).filter(row => row.event === 'retry-scheduled').length, attempts);
  cisco.resolve({ status: 'connected' }); await connecting;
  await h.runRetry();
  assert.equal(connections, priorFailures + 2); assert.equal(h.state().connection, 'connected');
  assert.equal(h.calls.ciscoConnect.length, 1); assert.equal(h.calls.launch.length, 1);
  h.app.quit(); assert.equal(h.timers.size, 0);
});

test('Win+Alt+V uses the actual Cisco state and unregisters on exit', async () => {
  let actual = 'disconnected';
  const h = await harness({ ciscoProfile: ciscoFixture, ciscoStatus: async () => ({ status: actual }) });
  assert.equal(h.shortcuts.size, 1);
  const toggle = h.shortcuts.get('Super+Alt+V'); assert.equal(typeof toggle, 'function');
  await toggle(); assert.equal(h.calls.ciscoConnect.length, 1); assert.equal(h.calls.ciscoDisconnect.length, 0);
  actual = 'connected';
  await toggle(); assert.equal(h.calls.ciscoDisconnect.length, 1);
  assert.equal(h.calls.launch.length, 0, 'VPN hotkey never restarts Codex');
  h.app.quit(); assert.equal(h.shortcuts.size, 0);
});
test('held or repeated hotkey cannot launch duplicate operations or edit credentials mid-toggle', async () => {
  const pending = deferred(); let checks = 0;
  const h = await harness({ ciscoProfile: ciscoFixture, ciscoStatus: async () => ++checks === 1 ? { status: 'disconnected' } : pending.promise });
  const toggle = h.shortcuts.get('Super+Alt+V'); const first = toggle(); await flush();
  await toggle(); assert.equal(h.state().cisco.busy, true); assert.equal(checks, 2);
  assert.equal((await h.action('forgetCisco')).ok, false);
  pending.resolve({ status: 'connected' }); await first;
  assert.equal(h.calls.ciscoDisconnect.length, 1); assert.equal(h.calls.ciscoConnect.length, 0);
  h.app.quit();
});
test('failed hotkey registration remains visible after a successful status refresh', async () => {
  const h = await harness({ shortcutUnavailable: true, ciscoStatus: async () => ({ status: 'connected' }) });
  assert.match(h.state().cisco.error, /Win\+Alt\+V/); assert.equal(h.shortcuts.size, 0); h.app.quit();
});
test('hotkey status errors never guess or disconnect a different state', async () => {
  let checks = 0;
  const h = await harness({ ciscoProfile: ciscoFixture, ciscoStatus: async () => { if (++checks > 1) throw Object.assign(new Error('Состояние неизвестно'), { code: 'CISCO_TIMEOUT' }); return { status: 'disconnected' }; } });
  await h.shortcuts.get('Super+Alt+V')();
  assert.equal(h.calls.ciscoConnect.length, 0); assert.equal(h.calls.ciscoDisconnect.length, 0);
  assert.equal(h.state().cisco.busy, false); assert.equal(h.windows[0].visible, true); h.app.quit();
});
test('updating restores the VPS proxy without restarting the active Codex chat', async () => {
  const h = await harness({ argv: ['--restore-proxy'], savedPassword: 'fixture-vps-password', settings: { autoConnect: true } });
  await flush();
  assert.equal(h.calls.connect.length, 1); assert.equal(h.calls.launch.length, 0);
  assert.equal(h.state().connection, 'connected'); h.app.quit();
});

test('show sidebar action enables and persists a visible pinned card', async () => {
  const h = await harness({ settings: { showWidget: false } });
  assert.equal((await h.action('showWidget')).ok, true);
  assert.equal(h.state().settings.showWidget, true); assert.equal(h.state().settings.widgetDisplays['1'].pinned, true);
  assert.equal(h.windows[1].visible, true); assert.equal(h.windows[2].visible, true);
  h.app.quit();
});





const separateAddress = {host:'192.0.2.10',port:2222,username:'test'};
const mainUrl = 'http://127.0.0.1:18899';
const codexUrl = 'http://127.0.0.1:18900';
function fixtures(t) {
  const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'companion-mock-'));
  t.after(() => fs.rmSync(directory,{recursive:true,force:true}));
  return {directory, savedPassword:'fixture-main'};
}

test('Only the main window edits websites and the independent site file does not change VPS settings',async t=>{
  const options=fixtures(t);
  const h=await harness(options);
  const before=JSON.stringify(h.state().settings);
  const {groups,rules,sites}=await h.action('sitesRead',{});
  assert.equal(groups.length,21);assert.equal(sites.enabled,false);
  assert.equal(sites.copilot,'ai');
  assert.equal((await h.action('openCopilot')).ok,false);
  assert.equal((await h.action('openCopilotApp',{url:'other:'})).ok,false);
  assert.deepEqual(h.calls.external,[]);
  assert.equal((await h.action('openCopilotApp')).ok,false);
  assert.deepEqual(h.calls.external,[]);
  const custom={...rules,custom:[{host:'https://foo.example.test/hidden?marker=1',route:'ai'}]};
  const saved=await h.action('sitesSave',{enabled:false,rules:custom});
  assert(saved.ok);
  const file=fs.readFileSync(path.join(options.directory,'site-routes.json'),'utf8');
  assert(!file.includes('marker') && file.includes('foo.example.test'));
  const checked=await h.action('sitesCheck',{input:'www.foo.example.test',rules:saved.rules});
  assert.equal(checked.route,'ai');
  const tab=h.windows[1].webContents;
  for(const name of ['sitesRead','sitesSave','sitesRefresh','sitesCheck','openCopilot','openCopilotApp']){
    const answer=await h.handlers.get('companion:action')({sender:tab,senderFrame:tab.mainFrame},name,{});
    assert.equal(answer.ok,false);
  }
  assert.equal(JSON.stringify(h.state().settings),before);
  assert.equal(h.calls.stop,0);
  h.app.quit();
});
async function configure(h) {
  const probe = await h.action('probeCodexServer',separateAddress);
  assert.equal(probe.ok,true);
  assert.equal('password' in h.calls.probe[0], false);
  assert.equal((await h.action('configureServer',{challenge:probe.challenge})).ok,false);
  const payload = {challenge:probe.challenge,password:'fixture-second',remember:true};
  const result = await h.action('configureCodexServer',payload);
  assert.equal(result.ok,true,result.error);
  assert.equal((await h.action('configureCodexServer',payload)).ok,false);
  await flush();
}

test('Copilot app uses only the dedicated AI proxy, independent of the PAC and Codex launch',async t=>{
  const opts=fixtures(t);
  const h=await harness(opts);t.after(()=>h.app.quit());
  await h.action('connectMain',{});
  assert.equal((await h.action('openCopilotApp')).ok,false);
  await configure(h);
  assert(!h.state().sites.enabled);
  assert.equal((await h.action('openCopilotApp')).ok,true);
  assert.equal(h.calls.inspected,codexUrl);
  assert.equal(h.calls.copilot[0].proxy,codexUrl);
  assert.equal(h.calls.copilot[0].approvedIdentity,undefined);
  assert.equal(h.calls.launch.length,0);
  assert.deepEqual(h.calls.external,[]);
  assert.equal((await h.action('openCopilotApp',{proxy:mainUrl})).ok,false);
  assert.equal(h.calls.copilot.length,1);
});

test('Copilot restart is opt-in, bound to the inspected instance, timeout and one successful use',async t=>{
  const opts=fixtures(t);
  let now=Date.now();opts.now=()=>now;
  opts.copilot={state:'other',identity:'91:123456'};
  const h=await harness(opts);t.after(()=>h.app.quit());
  await configure(h);
  const request=()=>h.action('openCopilotApp');
  const approve=token=>h.action('openCopilotApp',{approval:token});
  assert(!(await approve('made-up')).ok);
  let result=await request();
  assert.match(result.guard.title,/Copilot/);
  assert(!JSON.stringify(result).includes('91:123456'));
  opts.copilot.identity='92:456789';
  assert(!(await approve(result.guard.token)).ok);
  result=await request();
  now+=31000;
  assert(!(await approve(result.guard.token)).ok);
  assert(!h.calls.copilot);
  const {guard}=await request();
  assert((await approve(guard.token)).ok);
  assert.equal(h.calls.copilot[0].approvedIdentity,opts.copilot.identity);
  assert(!(await approve(guard.token)).ok);
  assert.equal(h.calls.copilot.length,1);
  assert.equal(h.calls.launch.length,0);
});

test('split proxy: two simultaneous routes, no relaunch on configuration, no shared password reuse',async t=>{
  const h=await harness(fixtures(t)); t.after(()=>h.app.quit());
  assert.equal(h.state().codexRoute.enabled,false);
  await h.action('connectVSCode',{});
  assert.equal(h.calls.vscode.proxyUrl,mainUrl);
  await configure(h);
  assert.equal(h.calls.launch.length,0);
  assert.equal(h.calls.separate.last,'fixture-second');
  assert.equal(h.calls.separate.config.host,separateAddress.host);
  assert.equal(h.calls.separate.hostKey,'ab'.repeat(32));
  assert.equal(h.calls.separatePrepare.password,'fixture-second');
  assert.equal(h.calls.separateVerify,codexUrl);
  assert.equal(h.calls.usage.at(-1).proxyUrl,codexUrl);
  assert.equal(h.calls.voice().password,'fixture-main');
  assert.equal(h.state().connection,'connected');
  assert.equal(h.state().codexConnected,true);
  assert.equal(h.state().codexRoute.hasPassword,true);
  assert.equal((await h.action('connect',{password:'never-forward'})).ok,false);
  assert.equal((await h.action('connectSeparateCodex',{})).ok,true);
  assert.equal(h.calls.launch.at(-1).proxyUrl,codexUrl);
  await h.action('connectDiscord',{});
  assert.equal(h.calls.discord.proxyUrl,mainUrl);
  assert.doesNotMatch(JSON.stringify(h.state())+JSON.stringify(h.diagnostics.recent),/fixture-second|fixture-main/);
  await h.action('disconnect');
  assert.equal(h.state().connection,'disconnected');
  assert.equal(h.state().codexConnected,true);
  await h.action('refresh');
  assert.equal(h.calls.usage.at(-1).proxyUrl,codexUrl);
  await h.action('connectVSCode');
  assert.equal(h.calls.vscode.proxyUrl,mainUrl);
  assert.equal(h.calls.connect.at(-1),'fixture-main');
  await h.action('enableCodexServer',{enabled:false});
  assert.equal(h.calls.separate.open,false);
  await h.action('connect');
  assert.equal(h.calls.launch.at(-1).proxyUrl,mainUrl);
  await h.action('enableCodexServer',{enabled:true});
  assert.equal(h.state().codexConnected,false);
  await h.action('connectSeparateCodex');
  assert.equal(h.calls.launch.at(-1).proxyUrl,codexUrl);
});
test('split proxy: loss never falls back to main, and never breaks Discord', async t=>{
  const opts=fixtures(t),h=await harness(opts);t.after(()=>h.app.quit());
  await configure(h);
  await h.action('connectDiscord');
  const count=h.calls.usage.length;
  h.calls.separate.emit('lost',new Error('fixture disconnect'));
  assert.equal(h.state().codexRoute.connection,'reconnecting');
  await h.action('refresh');
  assert.equal(h.calls.usage.length,count);
  assert.equal(h.state().connection,'connected');
  assert.equal(h.state().codexConnected,false);
  await h.action('disconnectCodexServer');
  opts.failDedicated=true;
  const result=await h.action('connectSeparateCodex');
  assert.equal(result.ok,false);
  assert.equal(h.calls.launch.length,0);
  assert.equal(h.state().codexRoute.connection,'error');
  await h.action('connectDiscord');
  assert.equal(h.calls.discord.proxyUrl,mainUrl);
  assert.equal(h.calls.usage.length,count);
});
test('split proxy: restore and both startup flags use matching servers',async t=>{
  const opts=fixtures(t);
  const h=await harness(opts);await configure(h);h.app.quit();
  opts.settings={autoConnect:true,autoDiscord:true};
  const restored=await harness({...opts, argv:['--restore-proxy']});await flush();
  assert.equal(restored.calls.launch.length,0);
  assert.equal(restored.calls.discord,undefined);
  assert.equal(restored.state().codexConnected,true);
  assert.equal(restored.state().connection,'connected');
  assert.equal(restored.calls.usage.at(-1).proxyUrl,codexUrl);
  restored.app.quit();
  const startup=await harness(opts);await flush();
  assert.equal(startup.calls.launch.at(-1).proxyUrl,codexUrl);
  assert.equal(startup.calls.discord.proxyUrl,mainUrl);
  assert.equal(startup.calls.discord.background,true);
  startup.app.quit();
  opts.failDedicated=true;
  const failed=await harness(opts);await flush();
  try{
    assert.equal(failed.calls.launch.length,0);
    assert.equal(failed.calls.discord.proxyUrl,mainUrl);
    assert.equal(failed.state().codexConnected,false);
  } finally {failed.app.quit()}
});
test('split proxy: Codex alone, no main credentials, independent password removal',async t=>{
  const opts={...fixtures(t),savedPassword:''};
  const h=await harness(opts);t.after(()=>h.app.quit());
  await configure(h);
  assert.equal((await h.action('saveSettings',{autoConnect:true})).ok,true);
  assert.equal((await h.action('saveSettings',{autoDiscord:true})).ok,false);
  assert.equal((await h.action('connectSeparateCodex')).ok,true);
  assert.equal(h.calls.connect.length,0);
  await h.action('forgetPassword');
  assert.equal(h.state().codexRoute.hasPassword,true);
  await h.action('forgetCodexPassword');
  assert.equal(h.state().codexRoute.hasPassword,false);
  assert.equal(h.state().settings.autoConnect,false);
  assert.equal((await h.action('connectSeparateCodex')).ok,false);
});

const activeTask = {
  id: '093ab1ae-86ec-7531-a802-b37271cbd844', title: 'fixture task', status: 'work', updatedAt: 1
};

test('Mini approvals are single-use, expire, and cannot authorize a different action', async t => {
  let now = 10000;
  const h = await harness({ ...fixtures(t), now: () => now, tasks: () => [activeTask] });
  t.after(() => { if (h.shortcuts.size) h.app.quit(); });
  const restart = guardToken(await h.action('connect'), 'Перезапустить');
  assert.equal(h.calls.launch.length, 0);
  assert.equal((await h.action('connect', { approval: restart })).ok, true);
  assert.equal(h.calls.launch.length, 1);
  const repeated = guardToken(await h.action('connect', { approval: restart }), 'Перезапустить');
  assert.notEqual(repeated, restart);
  assert.equal(h.calls.launch.length, 1);
  const first = guardToken(await h.action('disconnect', { approval: repeated }), 'Отключить');
  assert.equal(h.state().connection, 'connected');
  now += 30001;
  const fresh = guardToken(await h.action('disconnect', { approval: first }), 'Отключить');
  assert.notEqual(fresh, first);
  assert.equal(h.state().connection, 'connected');
  assert.equal((await h.action('disconnect', { approval: fresh })).ok, true);
  assert.equal(h.state().connection, 'disconnected');
  const again = guardToken(await h.action('disconnect', { approval: fresh }), 'Отключить');
  const exit = guardToken(await h.action('quit', { approval: again }), 'Выйти');
  assert.ok(h.shortcuts.size > 0);
  assert.doesNotMatch(JSON.stringify(h.state()) + JSON.stringify(h.diagnostics.recent), new RegExp(exit));
  assert.equal((await h.action('quit', { approval: exit })).ok, true);
  assert.equal(h.shortcuts.size, 0);
  assert.equal(h.timers.size, 0);
});

test('Mini checks fresh activity at action time, counts pending confirmations, and treats stale status cautiously', async t => {
  let fail = false;
  const items = [{...activeTask, status:'done'}];
  const h = await harness({ ...fixtures(t), tasks: () => {
    if (fail) throw new Error('fixture-private-path');
    return items.slice();
  } });
  t.after(() => h.app.quit());
  assert.equal((await h.action('connect')).ok, true, 'Recently finished tasks should not block a launch');
  items.push({...activeTask, id:'ask', status:'ask'});
  assert.equal(h.state().tasks.items.length, 1, 'Cached result still contains only a finished task');
  const result = await h.action('disconnect');
  guardToken(result, 'Отключить');
  assert.match(result.guard.body, /\b1\b/);
  assert.doesNotMatch(result.guard.body, /fixture task/);
  fail = true;
  await [...h.timers.values()].find(x => x.delay === 2000).fn();
  assert.equal(h.state().tasks.status, 'stale');
  const stale = await h.action('disconnect');
  guardToken(stale, 'Отключить');
  assert.match(stale.guard.body, /проверить активность/);
  assert.doesNotMatch(stale.guard.body, /fixture-private-path/);
  assert.equal(h.state().connection, 'connected');
  guardToken(await h.action('quit'), 'Выйти');
  guardToken(await h.action('connect'), 'Перезапустить');
  fail = false;
  items.pop();
  assert.equal((await h.action('disconnect')).ok, true);
});

test('Mini tray confirmations default to cancel and preserve the running app until confirmed', async t => {
  const opts = { ...fixtures(t), tasks: () => [activeTask] };
  const h = await harness(opts);
  t.after(() => { if (h.shortcuts.size) h.app.quit(); });
  assert.equal((await h.action('connectMain')).ok, true);
  const click = async label => h.calls.tray.find(item => item.label === label).click();
  await click('Перезапустить Codex');
  await click('Отключить');
  await click('Выйти');
  assert.equal(h.calls.prompts.length, 3);
  assert.ok(h.calls.prompts.every(p => p.defaultId === 0 && p.cancelId === 0 && p.buttons[0] === 'Отмена'));
  assert.equal(h.state().connection, 'connected');
  assert.equal(h.calls.launch.length, 0);
  assert.ok(h.shortcuts.size > 0);
  opts.confirmTray = true;
  await click('Отключить');
  assert.equal(h.state().connection, 'disconnected');
  await click('Выйти');
  assert.equal(h.shortcuts.size, 0);
});

test('Mini startup restores the proxy without relaunch when Codex is open or tasks cannot be ruled out', async t => {
  const opts = { ...fixtures(t), settings:{autoConnect:true} };
  for (const scenario of [
    { apps:{codexOpen:true} }, { tasks:() => [activeTask] }, { tasks:() => { throw new Error('unavailable'); } }
  ]) {
    const h = await harness({...opts, ...scenario});
    try {
      await flush();
      assert.equal(h.state().connection, 'connected');
      assert.equal(h.calls.launch.length, 0);
    } finally { h.app.quit(); }
  }
});

test('Mini guards the selected VPS only, and opens a task only through the matching Codex proxy', async t => {
  const opts = fixtures(t);
  const h = await harness(opts);
  t.after(() => h.app.quit());
  await configure(h);
  await h.action('connectMain');
  opts.tasks = () => [activeTask];
  await [...h.timers.values()].find(x => x.delay === 2000).fn();
  guardToken(await h.action('disconnectCodexServer'), 'Отключить');
  guardToken(await h.action('connectSeparateCodex'), 'Перезапустить');
  guardToken(await h.action('disconnectAll'), 'Отключить');
  guardToken(await h.action('connectCodexServer', {password:'replacement'}), 'Переподключить');
  assert.equal(h.state().codexConnected, true);
  assert.equal(h.calls.separate.last, 'fixture-second');
  assert.equal((await h.action('disconnect')).ok, true);
  assert.equal(h.state().connection, 'disconnected');
  assert.equal(h.state().codexConnected, true);
  const openTask = () => h.action('openTask', { id:activeTask.id });
  opts.runningProxy = mainUrl;
  assert.equal((await openTask()).ok, false);
  assert.equal(h.calls.running.url, codexUrl);
  assert.equal(h.calls.external.length, 0);
  opts.runningProxy = codexUrl;
  assert.equal((await openTask()).ok, true);
  assert.deepEqual(h.calls.external, ['codex://threads/' + activeTask.id]);
  assert.equal(h.calls.launch.length, 0);
  const approval = guardToken(await h.action('enableCodexServer', {enabled:false}), 'Сменить VPS');
  assert.equal(h.state().codexRoute.enabled, true);
  assert.equal((await h.action('enableCodexServer', {enabled:false, approval})).ok, true);
  assert.equal((await h.action('connectMain')).ok, true);
  const stops = h.calls.stop;
  await h.action('connectMain', { prepareServer: true });
  assert.equal(h.calls.stop, stops, 'The renderer cannot force re-provisioning of an active tunnel');
  assert.equal(h.calls.prepare.length, 0);
  guardToken(await h.action('disconnect'), 'Отключить');
  guardToken(await h.action('connectMain', {password:'replacement'}), 'Переподключить');
  assert.equal((await h.action('disconnectCodexServer')).ok, true);
  assert.equal(h.state().connection, 'connected');
  assert.equal(h.calls.connect.at(-1), 'fixture-main');
});

test('Mini retry switches independently cancel pending retries, persist, and never relaunch Codex', async t => {
  // CodexRoute runs in Node. The main process uses the VM clock managed by harness().
  t.mock.timers.enable({apis:['setTimeout']});
  const opts = fixtures(t);
  const h = await harness(opts);
  t.after(() => h.app.quit());
  await configure(h);
  await h.action('connectMain');
  const setting = async (key, value) => assert.equal((await h.action('saveMini', {key, value})).ok, true);
  const loseBoth = () => {
    h.calls.separate.emit('lost', new Error('fixture AI loss'));
    h.tunnel.emit('lost', new Error('fixture main loss'));
  };
  loseBoth();
  assert.equal(h.state().connection, 'reconnecting');
  assert.equal(h.state().codexRoute.connection, 'reconnecting');
  await setting('autoMain', false);
  assert.equal(h.state().connection, 'error');
  assert.equal(h.state().codexRoute.connection, 'reconnecting');
  assert.ok([...h.timers.values()].every(x => x.repeat));
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(h.state().codexRoute.connection, 'connected');
  assert.equal(h.state().connection, 'error');
  await setting('autoMain', true);
  await h.runRetry();
  assert.equal(h.state().connection, 'connected');
  loseBoth();
  await setting('autoAI', false);
  assert.equal(h.state().codexRoute.connection, 'error');
  assert.equal(h.state().connection, 'reconnecting');
  t.mock.timers.tick(10000);
  await h.runRetry();
  assert.equal(h.state().connection, 'connected');
  assert.equal(h.state().codexRoute.connection, 'error');
  assert.equal(h.calls.separate.open, false);
  await setting('autoAI', true);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(h.state().codexRoute.connection, 'connected');
  assert.equal(h.calls.launch.length, 0);
  await setting('autoAI', false);
  await setting('glass', false);
  const prefs = JSON.parse(fs.readFileSync(path.join(opts.directory, 'mini.json'), 'utf8'));
  assert.deepEqual(prefs, {glass:false, autoAI:false, autoMain:true});
  assert.equal(h.state().codexRoute.server.host, separateAddress.host);
  assert.equal(h.state().settings.server.host, TEST_SERVER.host);
});

test('Mini key confirmations are tied to the observed profile and cannot cross the VPS boundary', async t => {
  let now = 5000;
  const h = await harness({ ...fixtures(t), now: () => now,
    probe: ({host}) => ({ hostKey:(host === newAddress.host ? '11' : '22').repeat(32) }) });
  t.after(() => h.app.quit());
  const first = await h.action('probeServer', newAddress);
  assert.equal(first.ok, true);
  const configureAI = challenge => h.action('configureCodexServer', {
    challenge, ...newAddress, hostKey:'33'.repeat(32), password:'fixture-dedicated', remember:true
  });
  assert.equal((await configureAI(first.challenge)).ok, false);
  assert.equal((await h.action('probeCodexServer', {...separateAddress, password:'fixture-private'})).ok, false);
  const old = await h.action('probeCodexServer', separateAddress);
  assert.notEqual(first.fingerprint, old.fingerprint);
  assert.equal((await h.action('configureServer', {challenge:first.challenge})).ok, false);
  assert.equal((await h.action('configureServer', {challenge:old.challenge})).ok, false);
  now += 300001;
  assert.equal((await configureAI(old.challenge)).ok, false);
  assert.equal(h.calls.separatePrepare, undefined);
  const checked = await h.action('probeCodexServer', separateAddress);
  assert.equal((await configureAI(checked.challenge)).ok, true);
  assert.equal(h.state().codexRoute.fingerprint, checked.fingerprint);
  assert.equal(h.calls.separate.hostKey, '22'.repeat(32));
  assert.equal(h.calls.separate.config.host, separateAddress.host);
  assert.equal(h.state().settings.server.host, TEST_SERVER.host);
  assert.equal((await configureAI(checked.challenge)).ok, false);
  assert.ok(h.calls.probe.every(payload => !('password' in payload)));
});

test('Mini widgets cannot change either server, accept keys, consume a guard, or access diagnostics', async t => {
  const h = await harness({...fixtures(t), tasks:() => [activeTask]});
  t.after(() => h.app.quit());
  const approval = guardToken(await h.action('connect'), 'Перезапустить');
  const attempt = h.handlers.get('companion:action');
  for (const widget of h.windows.slice(1)) {
    const sender = widget.webContents;
    const event = { sender, senderFrame:sender.mainFrame };
    for (const name of ['connect', 'connectMain', 'probeServer', 'probeCodexServer', 'configureServer', 'configureCodexServer',
      'enableCodexServer', 'disconnect', 'disconnectCodexServer', 'disconnectAll', 'forgetPassword', 'forgetCodexPassword',
      'saveMini', 'saveSettings', 'openLogs', 'copyDiagnostics', 'quit']) {
      const result = await attempt(event, name, {approval, key:'autoMain', value:false});
      assert.equal(result.ok, false, name);
      assert.match(result.error, /основном окне/, name);
      assert.equal(result.guard, undefined);
    }
  }
  assert.equal(h.calls.connect.length + h.calls.probe.length + h.calls.open.length + h.calls.copied.length, 0);
  assert.equal(h.state().mini.autoMain, true);
  assert.equal((await h.action('connect', {approval})).ok, true);
  assert.equal(h.calls.launch.length, 1);
});

test('Mini rejects mismatched renderer documents and subframes even in known windows', async t => {
  const h = await harness(fixtures(t));
  t.after(() => h.app.quit());
  const act = h.handlers.get('companion:action');
  const read = h.handlers.get('companion:get-state');
  const [main, tab] = h.windows.map(win => win.webContents);
  for (const [sender, other] of [[main, tab], [tab, main]]) {
    const frame = sender.mainFrame;
    const subframe = { sender, senderFrame:{url:frame.url} };
    assert.throws(() => read(subframe), /Недопустимый источник/);
    await assert.rejects(act(subframe, 'refresh'), /Недопустимый источник/);
    const original = frame.url;
    frame.url = other.mainFrame.url;
    try {
      const swapped = { sender, senderFrame:frame };
      assert.throws(() => read(swapped), /Недопустимый источник/);
      await assert.rejects(act(swapped, 'refresh'), /Недопустимый источник/);
    } finally { frame.url = original; }
  }
});

test('Mini polls application status only while visible and follows the selected Codex proxy', async t => {
  const h = await harness({...fixtures(t), apps:{codex:true}});
  t.after(() => h.app.quit());
  const timer = [...h.timers.values()].find(x => x.repeat && x.delay === 7000);
  const poll = async () => { timer.fn(); await flush(); };
  await poll();
  assert.equal(h.calls.checks, undefined);
  h.windows[0].show();
  await poll();
  assert.equal(h.calls.checks.at(-1).main, mainUrl);
  assert.equal(h.calls.checks.at(-1).ai, mainUrl);
  assert.equal(h.state().apps.codex, true);
  await configure(h);
  await poll();
  assert.equal(h.calls.checks.at(-1).main, mainUrl);
  assert.equal(h.calls.checks.at(-1).ai, codexUrl);
  const count = h.calls.checks.length;
  h.windows[0].hide();
  await poll();
  assert.equal(h.calls.checks.length, count);
});

test('A live Discord call also protects the main route, even with no Codex tasks', async t => {
  const voice={status:'off'};
  const h = await harness({voice});
  t.after(()=>h.app.quit());
  assert.equal((await h.action('connectMain',{password:'test-only'})).ok,true);
  voice.status='ready';
  const r=await h.action('disconnect');
  assert.equal(r.ok,false);
  assert.match(r.guard.body,/Discord/);
  assert.equal(h.state().connection,'connected');
  assert.equal((await h.action('disconnect',{approval:r.guard.token})).ok,true);
  assert.equal(h.state().connection,'disconnected');
});


test('empty public profile never launches, stores or connects before configuration', async () => {
  const h=await harness({settings:{server:null,autoDiscord:true}});
  assert.equal(h.state().settings.server,null);
  assert.equal(h.state().serverFingerprint,'');
  const attempt=await h.action('connectMain',{password:'test-password'});
  assert.equal(attempt.ok,false);
  assert.match(attempt.error,/основной VPS/);
  assert.equal(h.calls.connect.length,0);
  assert.equal(h.calls.prepare.length,0);
  h.app.quit();
});
