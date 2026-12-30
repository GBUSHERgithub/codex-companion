'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, safeStorage, screen, dialog, powerMonitor, shell, clipboard, globalShortcut } = require('electron');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { Tunnel, verifyProxy, SERVER } = require('./tunnel.cjs');
const { serverAddress, serverProfile, fingerprint } = require('./server-profile.cjs');
const { probeHost, prepareServer } = require('./provision.cjs');
const { SettingsStore } = require('./settings.cjs');
const { CodexProfileStore } = require('./codex-profile.cjs');
const { CodexRoute } = require('./codex-route.cjs');
const { createBackend } = require('./codex.cjs');
const { findVSCode, launchVSCode } = require('./vscode.cjs');
const { findDiscord, launchDiscord } = require('./discord.cjs');
const { Diagnostics } = require('./diagnostics.cjs');
const { NotchController } = require('./notch.cjs');
const { TasksCatalog } = require('./tasks.cjs');
const { CiscoStore } = require('./cisco-store.cjs');
const { createCiscoBackend } = require('./cisco.cjs');

app.setName('Companion Mini Public');
app.setAppUserModelId('studio.companion.mini.public');
const publicData = path.join(app.getPath('appData'), 'Companion Mini Public');
require('node:fs').mkdirSync(publicData, { recursive: true });
app.setPath('userData', publicData);
app.setPath('sessionData', publicData);
let window, notch, tray, store, quitting = false, sessionPassword = '';
let operation = 0, busy = false, usageBusy = false, usageTimer, retryTimer, retries = 0;
let operationAbort, usageAbort;
let discordStartupPending = false;
let taskCatalog, taskTimer, tasksBusy = false;
let probeAbort, pendingServer, codexRoute;
let ciscoStore, ciscoAbort, ciscoPollAbort, ciscoTimer, ciscoBusy = false, ciscoGeneration = 0;
let ciscoToggleBusy = false, ciscoShortcutError = '';
const { Quality } = require('./quality.cjs');
const { MiniStore, risk, warning } = require('./mini.cjs');
const { SiteRouter } = require('./site-router.cjs');
let sites, stoppingSites=false;
const { appStatus } = require('./app-status.cjs');
const copilot = require('./copilot.cjs').createCopilot();
let copilotApproval, copilotBusy = false;
let diagnostics, quality, mini, statusTimer, checkingApps, approval;
let apps = {};
const log = event => { diagnostics?.write({ operation, ...event }); quality?.feed(event); };
const { discoverCodex, launchCodex, readUsage, runningWithProxy } = createBackend({ log });
const ciscoBackend = createCiscoBackend({ log });
process.on?.('uncaughtExceptionMonitor', error => log({ component: 'app', event: 'uncaught-exception', code: error.code, message: error.message }));
const tunnel = new Tunnel();
const { Voice } = require('./voice.cjs');
let voice;
const state = {
  connection: 'disconnected', statusText: 'Готов к подключению', error: null,
  settings: {}, hasPassword: false, usage: { status: 'empty', data: null, error: null },
  proxyIp: null, version: app.getVersion(), launching: false, platform: process.platform, tasks: { status: 'loading', items: [] },
  cisco: { status: 'idle', statusText: 'Cisco не проверен', error: null }
};

function codexProxy() {
  if (codexRoute?.enabled) return codexRoute.url;
  return state.connection === 'connected' ? tunnel.proxyUrl : null;
}
function snapshot(sender) {
  return { ...state, mini: mini?.values, nativeGlass: nativeGlass(), hasSession: Boolean(sessionPassword),
    ...(sender === window?.webContents ? { apps, quality: quality?.snapshot(), sites: sites?.snapshot() } : {}),
    codexConnected: Boolean(codexProxy()), codexRoute: codexRoute?.snapshot(),
    voice: voice?.value, voiceService: voice?.serviceIssue, ...notch?.snapshot(sender), settings: store.public(), hasPassword: store.hasPassword(), serverFingerprint: tunnel.hostKey ? fingerprint(tunnel.hostKey) : '',
    cisco: { ...state.cisco, ...ciscoStore?.public(), error: state.cisco.error || ciscoShortcutError || null, busy: busy || ciscoBusy || ciscoToggleBusy } };
}
function cancelCisco() {
  ++ciscoGeneration; ciscoAbort?.abort(); ciscoAbort = null;
  ciscoPollAbort?.abort(); ciscoPollAbort = null;
  if (ciscoBusy) state.cisco = { status: 'idle', statusText: 'Действие Cisco отменено', error: null };
  ciscoBusy = false;
}
async function refreshCisco() {
  if (quitting || busy || ciscoBusy || ciscoToggleBusy || ciscoPollAbort || !ciscoStore) return;
  if (process.platform !== 'win32') {
    state.cisco = { status: 'unsupported', statusText: 'Cisco Quick Login доступен в Windows', error: null }; broadcast(); return;
  }
  const abort = new AbortController(); ciscoPollAbort = abort;
  try {
    const result = await ciscoBackend.status({ cliPath: ciscoStore.public().cliPath, signal: abort.signal });
    if (ciscoPollAbort !== abort || quitting || abort.signal.aborted) return;
    state.cisco = { status: result.status, statusText: result.status === 'connected' ? 'Cisco подключён' : 'Cisco отключён',
      error: result.status === 'connected' ? null : state.cisco.error };
  } catch (error) {
    if (ciscoPollAbort !== abort || quitting || abort.signal.aborted) return;
    state.cisco = { status: 'error', statusText: 'Не удалось проверить Cisco', error: error.message };
  } finally { if (ciscoPollAbort === abort) { ciscoPollAbort = null; broadcast(); } }
}
async function toggleCisco() {
  if (quitting || busy || codexRoute?.busy || ciscoBusy || ciscoToggleBusy) return;
  ciscoToggleBusy = true;
  ciscoPollAbort?.abort(); ciscoPollAbort = null;
  const abort = new AbortController(); ciscoAbort = abort;
  broadcast();
  try {
    await runCisco('toggle', abort.signal);
    log({ component: 'cisco', event: 'shortcut-completed', status: state.cisco.status });
  } catch (error) {
    if (!abort.signal.aborted && !quitting && error.code !== 'CISCO_CANCELLED') {
      state.cisco = { status: 'error', statusText: 'Действие Cisco не выполнено', error: error.message };
      log({ component: 'cisco', event: 'shortcut-failed', code: error.code });
      showWindow();
    }
  } finally { ciscoToggleBusy = false; if (ciscoAbort === abort) ciscoAbort = null; broadcast(); }
}
async function runCisco(kind, parentSignal) {
  if (ciscoBusy) throw new Error('Дождись завершения действия Cisco.');
  if (process.platform !== 'win32') throw new Error('Cisco Quick Login доступен в Windows.');
  ciscoPollAbort?.abort(); ciscoPollAbort = null;
  const generation = ++ciscoGeneration;
  const abort = new AbortController(); ciscoAbort = abort; ciscoBusy = true;
  const cancel = () => abort.abort();
  parentSignal?.addEventListener('abort', cancel, { once: true });
  if (parentSignal?.aborted) abort.abort();
  state.cisco = { status: kind === 'toggle' ? 'checking' : kind === 'connect' ? 'connecting' : 'disconnecting', statusText: kind === 'toggle' ? 'Проверяем Cisco…' : kind === 'connect' ? 'Подключаем Cisco…' : 'Отключаем Cisco…', error: null };
  broadcast();
  try {
    let result;
    if (kind === 'connect' || kind === 'toggle') {
      const profile = ciscoStore.reveal();
      if (!profile && kind === 'connect') throw new Error('Сначала сохрани логин, пароль и TOTP в настройках Cisco.');
      diagnostics?.protect(profile?.password); diagnostics?.protect(profile?.totp.secret);
      result = await ciscoBackend[kind === 'toggle' ? 'toggle' : 'connect']({ profile, cliPath: ciscoStore.public().cliPath, signal: abort.signal,
        onStatus: update => {
          if (generation !== ciscoGeneration || abort.signal.aborted) return;
          const messages = { checking: 'Проверяем Cisco…', connecting: 'Подключаем Cisco…', disconnecting: 'Отключаем Cisco…', username: 'Выполняем вход в Cisco…', password: 'Выполняем вход в Cisco…', totp: 'Вводим одноразовый код…', waitingCode: 'Ожидаем свежий одноразовый код…' };
          const message = messages[typeof update === 'string' ? update : update?.stage];
          if (message) { state.cisco.statusText = message; broadcast(); }
        } });
    } else result = await ciscoBackend.disconnect({ cliPath: ciscoStore.public().cliPath, signal: abort.signal });
    if (generation !== ciscoGeneration || abort.signal.aborted) throw Object.assign(new Error('Действие Cisco отменено.'), { code: 'CISCO_CANCELLED' });
    state.cisco = { status: result.status, statusText: result.status === 'connected' ? 'Cisco подключён' : 'Cisco отключён', error: null };
    return result;
  } catch (error) {
    if (generation === ciscoGeneration) state.cisco = { status: abort.signal.aborted ? 'idle' : 'error', statusText: abort.signal.aborted ? 'Действие Cisco отменено' : 'Не удалось выполнить действие Cisco', error: abort.signal.aborted ? null : error.message };
    throw error;
  } finally {
    parentSignal?.removeEventListener('abort', cancel);
    if (generation === ciscoGeneration) { ciscoBusy = false; ciscoAbort = null; }
    broadcast();
  }
}
function applyServer() {
  const profile = store.public().server;
  tunnel.config = profile ? { ...SERVER, ...serverAddress(profile) } : SERVER;
  tunnel.hostKey = profile?.hostKey || '';
}
function broadcast() {
  sites?.note();
  for (const target of [window, ...(notch?.windows() || [])]) if (target && !target.isDestroyed()) target.webContents.send('companion:state', snapshot(target.webContents));
  updateTray();
}
function updateTray() {
  if (!tray) return;
  const primary = state.usage.data?.buckets.find(x => x.id === 'codex')?.primary ?? state.usage.data?.buckets[0]?.primary;
  const remaining = primary && state.usage.status === 'ready' ? `${primary.remaining}% осталось` : 'лимит не обновлён';
  const separate = codexRoute?.enabled;
  const connected = Boolean(codexProxy());
  const trayState = separate ? 'Codex ' + (connected ? 'подключён' : 'отключён') + ' · основной ' +
    (state.connection === 'connected' ? 'подключён' : 'отключён') : connected ? 'Подключён' : 'Нет подключения';
  tray.setToolTip(`Companion Mini Public · ${trayState} · ${remaining}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Открыть Companion Mini Public', click: showWindow },
    { label: (connected ? 'Перезапустить Codex' : 'Подключить и открыть Codex') + (separate ? ' · отдельный VPS' : ''), enabled: !busy && !codexRoute.busy && !ciscoBusy && !ciscoToggleBusy,
      click: async () => {
        if (!await trayGuard('connect')) return;
        if (codexRoute.enabled) {
          const route = codexRoute.snapshot();
          if (!route.hasPassword && !route.hasSession) showWindow();
          else codexRoute.connect({}, { launch: true }).catch(showError);
        } else if (!store.hasPassword() && !sessionPassword) showWindow();
        else connectAndLaunch({ remember: store.public().rememberPassword }).catch(showError);
      } },
    { label: state.connection === 'connected' ? 'Открыть VS Code через прокси' : 'Подключить и открыть VS Code', enabled: !busy && !ciscoBusy && !ciscoToggleBusy,
      click: () => { if (state.connection !== 'connected' && !store.hasPassword() && !sessionPassword) showWindow(); else connectAndLaunch({}, false, 'vscode').catch(showError); } },
    { label: state.connection === 'connected' ? 'Открыть Discord через прокси' : 'Подключить и открыть Discord', enabled: !busy && !ciscoBusy && !ciscoToggleBusy,
      click: () => { if (state.connection !== 'connected' && !store.hasPassword() && !sessionPassword) showWindow(); else connectAndLaunch({}, false, 'discord').catch(showError); } },
    { label: 'Обновить лимиты', enabled: connected && !usageBusy, click: () => refreshUsage() },
    { label: state.cisco.status === 'connected' ? 'Отключить Cisco' : 'Подключить Cisco', enabled: !busy && !ciscoBusy,
      click: () => { if (!ciscoStore.public().configured && state.cisco.status !== 'connected') showWindow(); else runCisco(state.cisco.status === 'connected' ? 'disconnect' : 'connect').catch(() => {}); } },
    { label: 'Переключить Cisco · Win+Alt+V', enabled: !busy && !ciscoBusy && !ciscoToggleBusy, click: toggleCisco },
    { type: 'separator' },
    ...(separate ? [{ label: 'Отключить VPS для Codex', enabled: codexRoute.connection !== 'disconnected' || codexRoute.busy,
      click: async () => { if (await trayGuard('disconnectCodexServer')) disconnectAI(); } }] : []),
    { label: separate ? 'Отключить основной VPS' : 'Отключить', enabled: ['connected','reconnecting'].includes(state.connection) || busy, click: async () => { if (await trayGuard('disconnect')) disconnect(); } },
    { label: 'Выйти', click: async () => { if (await trayGuard('quit')) app.quit(); } }
  ]));
}
function showError(error) {
  log({ component: 'app', event: 'action-error', code: error?.code, message: error?.message });
  // Only our own mapped messages reach this layer; no subprocess stderr or SSH payloads.
  state.error = error?.message || 'Действие не выполнено. Повтори попытку.';
  broadcast();
}
function showWindow() {
  if (quitting || !window || window.isDestroyed()) return;
  const visible = window.isVisible() && !window.isMinimized?.();
  if (window.isMinimized?.()) window.restore();
  window.show();
  window.focus();
  // Clicking the tray again need not emit another native 'show' event.
  if (visible) paintMainWindow();
}

// A hidden Chromium surface can still be throttled when Windows first shows
// the acrylic frame. Request a full frame now and one after the transition.
// Only the main window needs this. Keep the existing page, edits and dialogs.
let paintTimer;
function endMainPaint() {
  if (!paintTimer) return;
  clearTimeout(paintTimer);
  paintTimer = null;
  if (!window.isDestroyed() && !window.webContents.isDestroyed?.())
    window.webContents.setBackgroundThrottling?.(true);
}
function paintMainWindow() {
  if (quitting || !window || window.isDestroyed() || window.isMinimized?.()) return;
  const web = window.webContents;
  if (web.isDestroyed?.()) return;
  if (web.isCrashed?.()) {
    endMainPaint();
    if (!web.isLoading?.()) web.reload();
    return;
  }
  if (!paintTimer) web.setBackgroundThrottling?.(false);
  else clearTimeout(paintTimer);
  paintTimer = setTimeout(() => {
    endMainPaint();
    if (!quitting && !window.isDestroyed() && window.isVisible() && !window.isMinimized?.() &&
        !web.isDestroyed?.() && !web.isCrashed?.()) web.invalidate?.();
  }, 200);
  if (!web.isLoadingMainFrame?.()) web.send('companion:state', snapshot(web));
  web.invalidate?.();
}
function secureWindow(options, file) {
  const win = new BrowserWindow({
    ...options,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  win.webContents.on('did-finish-load', broadcast);
  win.webContents.on('did-fail-load', (_event, code, description) => log({ component: 'ui', event: 'load-failed', code, description }));
  win.webContents.on('render-process-gone', (_event, details) => log({ component: 'ui', event: 'process-gone', reason: details.reason, exitCode: details.exitCode }));
  win.loadFile(path.join(__dirname, file));
  return win;
}
function applyWidget() { notch?.setEnabled(store.public().showWidget); }
async function refreshTasks() {
  if (quitting || tasksBusy || !taskCatalog) return;
  tasksBusy = true;
  try {
    const items = await taskCatalog.read();
    if (quitting) return;
    state.tasks = { status: 'ready', items };
  } catch {
    if (quitting) return;
    state.tasks = { ...state.tasks, status: state.tasks.status === 'ready' || state.tasks.status === 'stale' ? 'stale' : 'error' };
  } finally {
    tasksBusy = false;
    if (!quitting) {
      notch?.updateTasks(state.tasks.items.length, ['ready', 'stale'].includes(state.tasks.status));
      broadcast();
    }
  }
}
function panelContextMenu(owner) {
  Menu.buildFromTemplate([
    { label: 'Настройки', click: showWindow },
    { label: 'Обновить лимиты', enabled: Boolean(codexProxy()), click: () => refreshUsage() },
    { type: 'separator' },
    { label: 'Свернуть панель', click: () => notch.action(owner.webContents, 'collapseWidget', {}) },
    { label: 'Выйти', click: async () => { if (await trayGuard('quit')) app.quit(); } }
  ]).popup({ window: owner });
}
function authorize(event) {
  const allowed = [window, ...(notch?.windows() || [])].filter(x => x && !x.isDestroyed());
  const urls = ['index.html', 'widget.html'].map(file => pathToFileURL(path.join(__dirname, file)).href);
  if (!allowed.some(x => x.webContents === event.sender) || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url !== urls[event.sender === window?.webContents ? 0 : 1]) {
    throw new Error('Недопустимый источник запроса.');
  }
}
function pauseUsage() {
  clearInterval(usageTimer); usageTimer = null;
  const previous = usageAbort; usageAbort = null; previous?.abort(); usageBusy = false;
  state.usage.status = state.usage.data ? 'stale' : 'empty';
  state.usage.error = null;
}
async function refreshUsage() {
  const proxyUrl = codexProxy();
  if (usageBusy || !proxyUrl) return;
  usageBusy = true;
  const abort = new AbortController(); usageAbort = abort;
  state.usage.status = 'loading'; state.usage.error = null; broadcast();
  log({ component: 'usage', event: 'refresh-start' });
  try {
    const paths = await discoverCodex(store.public());
    if (!paths.cliPath) throw new Error('Не найден служебный файл Codex. Укажи codex.exe в настройках.');
    if (abort.signal.aborted || codexProxy() !== proxyUrl) return;
    const data = await readUsage({ cliPath: paths.cliPath, proxyUrl, signal: abort.signal });
    if (usageAbort !== abort || codexProxy() !== proxyUrl) return;
    state.usage = { status: 'ready', data, error: null };
    log({ component: 'usage', event: 'refresh-success', bucketCount: data.buckets.length });
  } catch (error) {
    if (usageAbort !== abort || codexProxy() !== proxyUrl) return;
    state.usage.status = state.usage.data ? 'stale' : 'error';
    state.usage.error = error.message;
    log({ component: 'usage', event: 'refresh-failed', code: error.code, message: error.message });
  } finally { if (usageAbort === abort) { usageAbort = null; usageBusy = false; } broadcast(); }
}
function startUsage() {
  clearInterval(usageTimer);
  refreshUsage(); usageTimer = setInterval(refreshUsage, 60000);
}
let lastDedicatedUrl = null;
let lastMode = false;
function dedicatedChanged() {
  if (quitting) return;
  const url = codexRoute.url;
  if (lastDedicatedUrl !== url || lastMode !== codexRoute.enabled) {
    lastDedicatedUrl = url;
    lastMode = codexRoute.enabled;
    pauseUsage();
    if (codexProxy()) startUsage();
  }
  broadcast();
}
async function openCodex(proxyUrl, signal) {
  const paths = await discoverCodex(store.public());
  signal.throwIfAborted();
  if (!paths.desktopPath) throw new Error('Приложение Codex не найдено. Выбери ChatGPT.exe в настройках.');
  if (!proxyUrl || proxyUrl !== codexProxy()) throw new Error('Сначала подключи выбранный VPS для Codex.');
  const result = await launchCodex({ desktopPath: paths.desktopPath, proxyUrl, signal });
  log({ component: 'codex', event: 'launch-success', pid: result.pid, restarted: result.restarted });
  return result;
}
async function confirmRestart() {
  const result = await dialog.showMessageBox({
    type: 'info', title: 'Discord уже открыт', message: 'Чтобы применить прокси, нужно выйти из Discord.',
    detail: 'Нажми правой кнопкой на значок Discord возле часов и выбери «Выйти из Discord». Затем нажми «Продолжить». Пока идёт звонок, можно отложить запуск.',
    buttons: ['Продолжить', 'Позже'], defaultId: 0, cancelId: 1, noLink: true
  });
  return result.response === 0;
}

async function connectAndLaunch(payload = {}, reconnectOnly = false, target = 'codex') {
  if (target === 'codex' && !reconnectOnly && codexRoute.enabled) throw new Error('Для Codex выбран отдельный VPS. Используй его кнопку запуска.');
  if (busy || ciscoBusy || ciscoToggleBusy) return;
  if (process.platform !== 'win32' && !process.argv.includes('--development')) {
    throw new Error('Эта сборка предназначена для Windows 10/11.');
  }
  if (payload.password !== undefined && (typeof payload.password !== 'string' || payload.password.length > 4096)) throw new Error('Проверь введённый пароль.');
  if (!store.public().server) throw new Error('Сначала настрой основной VPS и подтверди SSH-ключ.');
  const isVSCode = target === 'vscode';
  const isDiscord = target === 'discord';
  const auxiliary = isVSCode || isDiscord;
  const reuseTunnel = auxiliary && state.connection === 'connected';
  const password = reuseTunnel ? '' : payload.password || sessionPassword || store.reveal();
  if (!reuseTunnel && !password) throw new Error('Введи пароль VPS, чтобы подключиться.');
  if (password) diagnostics?.protect(password);
  if ((discordStartupPending || reconnectOnly) && password && store.public().server.prepared && store.hasPassword() && !payload.password) sessionPassword = password;
  const remember = payload.remember === undefined ? store.public().rememberPassword : payload.remember === true;
  busy = true; clearTimeout(retryTimer);
  operationAbort?.abort();
  if (!reuseTunnel && !codexRoute.enabled) pauseUsage();
  operationAbort = new AbortController();
  const abort = operationAbort;
  const generation = reuseTunnel ? operation : ++operation;
  log({ component: 'connection', event: 'start', reconnectOnly });
  state.error = null; state.launching = !reconnectOnly; state.launchTarget = target;
  try {
    const executable = isVSCode ? await findVSCode() : isDiscord ? await findDiscord() : null;
    if (generation !== operation) return;
    if (!reconnectOnly && !auxiliary && ciscoStore.public().connectBeforeCodex) {
      // A newly established Cisco connection can change routes. Reopen our own
      // SSH tunnel afterwards instead of letting its old socket abort this chain.
      tunnel.stop(); state.connection = 'connecting'; state.proxyIp = null;
      state.statusText = 'Подключаем рабочий VPN…'; broadcast();
      await runCisco('connect', abort.signal);
      if (generation !== operation) return;
    }
    const profile = store.public().server;
    if (!reuseTunnel && !profile.prepared) {
      state.connection = 'connecting'; state.statusText = 'Проверяем и готовим сервер…'; broadcast();
      tunnel.stop();
      await prepareServer({ server: serverAddress(profile), hostKey: profile.hostKey, password, signal: abort.signal,
        log: event => {
          log(event);
          if (generation !== operation) return;
          const labels = { preflight: 'Проверяем ОС и права…', packages: 'Устанавливаем локальный прокси…', configure: 'Настраиваем локальный прокси…', start: 'Запускаем службу прокси…', reuse: 'Проверяем готовую службу…', verify: 'Проверяем службу прокси…' };
          if (labels[event.stage]) { state.statusText = labels[event.stage]; broadcast(); }
        } });
      if (generation !== operation) return;
      store.save({ server: { ...profile, prepared: true } });
    }
    if (!reuseTunnel && (state.connection !== 'connected' || (payload.password && payload.password !== sessionPassword))) {
      state.connection = reconnectOnly ? 'reconnecting' : 'connecting'; state.statusText = 'Подключаемся к VPS…'; broadcast();
      await tunnel.connect(password);
      log({ component: 'ssh', event: 'authenticated' });
      if (generation !== operation) return;
      state.statusText = 'Проверяем подключение…'; broadcast();
      const ip = await verifyProxy(tunnel.proxyUrl, null);
      if (generation !== operation) return;
      state.proxyIp = ip; state.connection = 'connected';
      log({ component: 'proxy', event: 'verified', ip });
    }
    if (!reuseTunnel) {
      sessionPassword = password;
      if (remember && (!store.hasPassword() || payload.password)) store.remember(password);
      else if (!remember && store.hasPassword()) store.forget(codexRoute.enabled);
    }
    voice?.watch(() => state.connection === 'connected' && !quitting && sessionPassword
      ? {server:tunnel.config,hostKey:tunnel.hostKey,password:sessionPassword} : null);
    retries = 0;
    if (isDiscord) {
      discordStartupPending = false;
      state.statusText = 'Открываем Discord через прокси…'; broadcast();
      const result = await launchDiscord({ executable, proxyUrl: tunnel.proxyUrl, signal: abort.signal, confirmRestart });
      if (generation !== operation) return;
      state.statusText = 'Discord запущен через прокси';
      log({ component: 'discord', event: 'launch-success', pid: result.pid });
    } else if (isVSCode) {
      state.statusText = 'Открываем VS Code через прокси…'; broadcast();
      const result = await launchVSCode({ executable, proxyUrl: tunnel.proxyUrl, newWindow: payload.newWindow === true,
        userData: path.join(app.getPath('userData'), 'VS Code'), signal: abort.signal });
      if (generation !== operation) return;
      state.statusText = 'VS Code открыт · подключение активно';
      log({ component: 'vscode', event: 'launch-success', pid: result.pid });
    } else if (!reconnectOnly) {
      state.statusText = 'Запускаем Codex через VPS…'; broadcast();
      const result = await openCodex(tunnel.proxyUrl, abort.signal);
      if (generation !== operation) return;
      state.statusText = result.restarted ? 'Codex перезапущен · подключение активно' : 'Codex запущен · подключение активно';
    } else state.statusText = 'Подключение восстановлено';
    if (!reuseTunnel && !codexRoute.enabled) startUsage();
    return { ok: true };
  } catch (error) {
    if (generation !== operation) return;
    if (state.connection !== 'connected') { tunnel.stop(); state.connection = 'error'; state.proxyIp = null; }
    state.error = error.message; state.statusText = state.connection === 'connected' ? `Туннель работает · ${isVSCode ? 'VS Code' : isDiscord ? 'Discord' : 'Codex'} не запущен` : 'Не удалось подключиться';
    if (!codexRoute.enabled && !reuseTunnel && state.connection === 'connected') startUsage();
    log({ component: 'connection', event: 'failed', code: error.code, message: error.message, tunnelConnected: state.connection === 'connected' });
    if (reconnectOnly || (discordStartupPending && state.connection !== 'connected')) scheduleReconnect();
    return { ok: false, error: state.error };
  } finally {
    // Login may precede network availability. Consume the request only after verification,
    // even if the first connection failed. Later reconnects should not reopen a closed Discord.
    if (generation === operation && discordStartupPending && state.connection === 'connected') {
      discordStartupPending = false;
      if (store.public().autoDiscord) {
        try {
          const result = await launchDiscord({ executable: await findDiscord(), proxyUrl: tunnel.proxyUrl,
            signal: abort.signal, background: true });
          if (generation === operation) {
            if (reconnectOnly) state.statusText = 'Discord запущен через прокси';
            log({ component: 'discord', event: result.alreadyOpen ? 'already-open' : 'launch-success', pid: result.pid, background: true });
          }
        } catch (error) {
          if (generation === operation) {
            state.error = error.message;
            log({ component: 'discord', event: 'startup-failed', message: error.message });
          }
        }
      }
    }
    if (generation === operation) { busy = false; state.launching = false; }
    broadcast();
  }
}
function scheduleReconnect() {
  clearTimeout(retryTimer);
  if (!sessionPassword || quitting || !mini.values.autoMain || retries >= 5) return;
  if (ciscoBusy || ciscoToggleBusy) {
    state.connection = 'reconnecting'; state.statusText = 'Ждём завершения подключения Cisco…';
    retryTimer = setTimeout(scheduleReconnect, 1000);
    return;
  }
  const delay = Math.min(30000, 5000 * 2 ** retries++);
  log({ component: 'connection', event: 'retry-scheduled', attempt: retries, delayMs: delay });
  state.connection = 'reconnecting'; state.statusText = `Восстановим соединение через ${delay / 1000} сек.`;
  const attempt = () => {
    if (!sessionPassword || quitting || !mini.values.autoMain) return;
    // Cisco may start after this retry was scheduled. Keep this same attempt
    // pending, including the fifth one, rather than consuming it while busy.
    if (busy || ciscoBusy || ciscoToggleBusy) { retryTimer = setTimeout(attempt, 1000); return; }
    connectAndLaunch({ remember: store.public().rememberPassword }, true).catch(showError);
  };
  retryTimer = setTimeout(attempt, delay);
}
tunnel.on('lost', error => {
  log({ component: 'ssh', event: 'lost', message: error.message });
  operationAbort?.abort();
  ++operation; busy = false; state.launching = false;
  if (!codexRoute.enabled) pauseUsage();
  state.connection = 'error'; state.proxyIp = null; state.error = error.message; state.statusText = 'Нет подключения к основному VPS';
  scheduleReconnect(); broadcast();
});
function disconnect() {
  voice?.stop();
  discordStartupPending = false;
  log({ component: 'connection', event: 'manual-disconnect' });
  probeAbort?.abort(); probeAbort = null; pendingServer = null;
  operationAbort?.abort();
  cancelCisco();
  ++operation; busy = false; state.launching = false; clearTimeout(retryTimer);
  if (!codexRoute.enabled) pauseUsage();
  tunnel.stop();
  sessionPassword = ''; state.connection = 'disconnected'; state.proxyIp = null; state.error = null; state.statusText = 'Подключение выключено'; broadcast();
}
function nativeGlass() {
  return process.platform === 'win32' && Number(os.release().split('.')[2]) >= 22621;
}
function resizeMini(height) {
  if (!Number.isFinite(height)) return;
  const bounds = window.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  // At fractional Windows scaling a logical bounds round trip can add a pixel.
  // Use the design width on every resize instead of feeding that pixel back.
  const width = 406;
  const h = Math.min(Math.max(192, Math.ceil(height)), area.height - 16, 750);
  const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - h));
  const x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - width));
  if (Math.abs(bounds.height-h)>1 || bounds.y !== y || bounds.x !== x || Math.abs(bounds.width-width)>2)
    window.setBounds({ width, x, y, height: h });
}
async function checkApps(focus) {
  if (quitting || (checkingApps && !focus)) return;
  const check = checkingApps = Symbol();
  try {
    const main = 'http://127.0.0.1:' + SERVER.localPort;
    const ai = codexRoute.enabled ? 'http://127.0.0.1:' + (SERVER.localPort + 1) : main;
    const result = await appStatus({ main, ai, focus });
    if (checkingApps === check && !quitting) { apps = result; broadcast(); }
    return result;
  } catch {
    if (checkingApps === check && !quitting) { apps = { unknown: true }; broadcast(); }
    return { unknown: true };
  } finally { if (checkingApps === check) checkingApps = null; }
}
async function openCopilotApp(payload) {
  if (copilotBusy) return {ok:false,error:'Copilot уже запускается.'};
  if (Object.keys(payload).some(k=>k!=='approval')) return {ok:false,error:'Параметры запуска не поддерживаются.'};
  const proxy=codexRoute.url;
  const prior=copilotApproval;
  copilotApproval=null;
  if (!proxy || !codexRoute.ready) return {ok:false,error:'Для приложения Copilot нужен подключённый VPS для AI.'};
  copilotBusy=true;
  try {
    const current=await copilot.inspect({proxy});
    if (current.state==='missing') return {ok:false,error:'Приложение Copilot не найдено. Через правый клик можно открыть сайт.'};
    let approvedIdentity;
    if (current.state==='other') {
      if (!current.identity) return {ok:false,error:'Не удалось проверить окно Copilot.'};
      if (payload.approval===undefined) {
        const token=randomBytes(24).toString('hex');
        copilotApproval={token,identity:current.identity,proxy,until:Date.now()+30000};
        return {ok:false,guard:{token,title:'Перезапустить Copilot?',label:'Перезапустить',
          body:'Copilot запущен без нужного VPS. Сохрани черновики перед перезапуском приложения.'}};
      }
      if (!prior || payload.approval!==prior.token || prior.until<=Date.now() ||
          prior.identity!==current.identity || prior.proxy!==proxy)
        return {ok:false,error:'Окно Copilot изменилось или подтверждение истекло. Нажми на значок ещё раз.'};
      approvedIdentity=prior.identity;
    }
    if (quitting || codexRoute.url!==proxy) return {ok:false,error:'Проверь подключение VPS для AI.'};
    const result=await copilot.open({proxy,approvedIdentity});
    if (result.ok && !quitting) { apps={...apps,copilot:true,copilotOpen:true}; broadcast(); }
    return result;
  } catch {
    return {ok:false,error:'Не удалось открыть Copilot через VPS для AI. Проверь приложение.'};
  } finally { copilotBusy=false; }
}
async function guardWarning() {
  try { return warning({status:'ready', items: await taskCatalog.read()}); }
  catch { return warning({status:'error', items:[]}); }
}
function actionRisk(name, payload={}) {
  const codex = risk(name, codexRoute.enabled, payload);
  const call = ['starting','ready'].includes(voice?.value?.status) &&
    (['disconnect','disconnectAll','configureServer','quit'].includes(name) || (name==='connectMain' && !!payload.password));
  const label = codex || (call && (name==='configureServer'?'Сменить VPS':name==='connectMain'?'Переподключить':'Отключить'));
  const title = call ? 'Звонок Discord' : 'Задачи Codex';
  const describe = !call ? guardWarning : async () =>
    [codex && await guardWarning(), 'Сейчас идёт голосовой сеанс Discord. Связь прервётся.'].filter(Boolean).join(' ');
  return { label, title, call, describe };
}
async function trayGuard(name) {
  const {label, title, describe} = actionRisk(name);
  if (!label) return true;
  const detail = await describe();
  if (!detail) return true;
  const result = await dialog.showMessageBox({
    type: 'warning', title: 'Компаньон', message: title, detail,
    buttons: ['Отмена', label], defaultId: 0, cancelId: 0, noLink: true
  });
  return result.response === 1;
}
function disconnectAI() {
  log({component:'codex-ssh', event:'manual-disconnect'});
  codexRoute.disconnect();
}
function changeMini(key, value) {
  mini.set(key, value);
  if (key === 'glass' && nativeGlass()) window.setBackgroundMaterial?.(value ? 'acrylic' : 'none');
  if (key === 'autoAI') codexRoute.changeRetry(value);
  if (key === 'autoMain') {
    if (!value) {
      clearTimeout(retryTimer);
      if (!busy && state.connection === 'reconnecting') {
        state.connection = 'error';
        state.statusText = 'Нет подключения к основному VPS';
      }
    } else if (state.connection === 'error' && sessionPassword) { retries = 0; scheduleReconnect(); }
  }
}

async function handleAction(event, name, payload = {}) {
  authorize(event);
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Некорректные параметры.');
    if (['probeCodexServer', 'configureCodexServer', 'enableCodexServer', 'forgetCodexPassword', 'connectCodexServer',
         'connectSeparateCodex', 'disconnectCodexServer', 'connectMain'].includes(name)) {
      if (event.sender !== window.webContents || event.senderFrame.url !== pathToFileURL(path.join(__dirname, 'index.html')).href) {
        return { ok: false, error: 'Действие доступно в основном окне.' };
      }
      if (name !== 'disconnectCodexServer' && (ciscoBusy || ciscoToggleBusy || (name !== 'connectMain' && codexRoute.busy) ||
          (busy && (!codexRoute.enabled || name === 'enableCodexServer')))) {
        return { ok: false, error: 'Дождись завершения подключения.' };
      }
    }
    if (ciscoToggleBusy && ['saveCisco', 'forgetCisco', 'connectCisco', 'disconnectCisco', 'connect', 'connectVSCode', 'connectDiscord', 'probeServer', 'configureServer'].includes(name)) {
      return { ok: false, error: 'Дождись завершения переключения Cisco.' };
    }
    const mainUI = event.sender === window.webContents;
    if (!mainUI && !['openTask', 'toggleWidgetPinned', 'collapseWidget', 'widgetDrag', 'show', 'refresh', 'hide'].includes(name))
      return { ok: false, error: 'Действие доступно в основном окне.' };
    const {label, title, call, describe} = actionRisk(name,payload);
    if (label) {
      const confirmed = approval && approval.name === name && approval.token === payload.approval &&
        approval.mode === codexRoute.enabled && approval.call === call && approval.until > Date.now();
      approval = null;
      if (!confirmed) {
        const body = await describe();
        if (body) {
          const token = randomBytes(24).toString('hex');
          approval = { name, token, call, mode: codexRoute.enabled, until: Date.now() + 30000 };
          return { ok:false, guard:{ token, title, label, body } };
        }
      }
    }
    switch (name) {
      case 'openCopilotApp': return await openCopilotApp(payload);
      case 'openCopilot': {
        if (Object.keys(payload).length) return {ok:false,error:'Параметры запуска не поддерживаются.'};
        try {
          if (!await sites.prepareCopilot())
            return {ok:false,error:'Маршрут Copilot пока недоступен. Проверь «Сайты и маршруты».'};
          await shell.openExternal('https://copilot.com/');
          return {ok:true};
        } catch {
          return {ok:false,error:'Не удалось открыть сайт Copilot.'};
        }
      }
      case 'sitesRead': return sites.read();
      case 'sitesSave': return await sites.save(payload);
      case 'sitesRefresh': return await sites.refresh(true);
      case 'sitesCheck': return sites.check(payload);
      case 'miniSize': resizeMini(payload.height); return { ok:true };
      case 'saveMini': changeMini(payload.key, payload.value); break;
      case 'measure': {
        const ms = await quality.sample(payload.route);
        return ms === null ? { ok:false, error:'Нет ответа от прокси. Проверь подключение.' } : { ok:true, ms };
      }
      case 'focusApp': {
        if (!['codex','vscode','discord'].includes(payload.app)) return { ok:false, error:'Приложение недоступно.' };
        const result = await checkApps(payload.app);
        return { ok:true, active:Boolean(result?.[payload.app]), focused:Boolean(result?.focused), unknown: Boolean(result?.unknown), codexOpen:Boolean(result?.codexOpen) };
      }
      case 'checkApps': await checkApps(); return { ok:true };
      case 'disconnectAll': disconnectAI(); disconnect(); break;

      case 'saveCisco':
        if (busy || ciscoBusy) return { ok: false, error: 'Дождись завершения подключения.' };
        for (const value of [payload.password, payload.totpInput]) diagnostics?.protect(value);
        ciscoStore.save(payload); state.cisco.error = null;
        break;
      case 'forgetCisco':
        if (busy || ciscoBusy) return { ok: false, error: 'Сначала отмени текущее действие Cisco.' };
        ciscoStore.forget(); state.cisco.error = null;
        break;
      case 'connectCisco':
      case 'disconnectCisco':
        if (busy || ciscoBusy) return { ok: false, error: 'Дождись завершения подключения.' };
        await runCisco(name === 'connectCisco' ? 'connect' : 'disconnect'); break;
      case 'refreshCisco': await refreshCisco(); break;
      case 'cancelCisco':
        if (busy && ciscoBusy) disconnect(); else { cancelCisco(); broadcast(); }
        refreshCisco(); break;
      case 'probeCodexServer':
      case 'probeServer': {
        const dedicated = name === 'probeCodexServer';
        if ((!dedicated && busy) || ciscoBusy) return { ok: false, error: 'Дождись завершения подключения или нажми «Отключить».' };
        if (Object.keys(payload).some(key => !['host', 'port', 'username'].includes(key))) throw new Error('Для проверки ключа нужны только IP, SSH-порт и логин.');
        const address = serverAddress(payload);
        probeAbort?.abort(); pendingServer = null;
        const abort = new AbortController(); probeAbort = abort;
        try {
          const result = await probeHost({ ...address, signal: abort.signal });
          if (probeAbort !== abort || abort.signal.aborted || quitting) return { ok: false, error: 'Проверка отменена.' };
          const profile = serverProfile({ ...address, hostKey: result.hostKey, prepared: false });
          const challenge = randomBytes(24).toString('hex');
          pendingServer = { dedicated, profile, challenge, expiresAt: Date.now() + 5 * 60000 };
          return { ok: true, challenge, fingerprint: fingerprint(profile.hostKey) };
        } finally { if (probeAbort === abort) probeAbort = null; }
      }
      case 'configureCodexServer':
      case 'configureServer': {
        const dedicated = name === 'configureCodexServer';
        if ((!dedicated && busy) || ciscoBusy) return { ok: false, error: 'Дождись завершения подключения или нажми «Отключить».' };
        if (!pendingServer || pendingServer.dedicated !== dedicated || payload.challenge !== pendingServer.challenge || Date.now() > pendingServer.expiresAt) {
          return { ok: false, error: 'Проверка ключа истекла. Проверь сервер ещё раз.' };
        }
        const profile = pendingServer.profile;
        pendingServer = null;
        if (dedicated) {
          try { return await codexRoute.configure(profile, payload); }
          finally { checkAutoConnect(); }
        }
        store.replaceServer(profile, codexRoute.enabled);
        disconnect(); applyServer(); broadcast();
        log({ component: 'server', event: 'profile-confirmed' });
        return { ok: true };
      }
      case 'enableCodexServer':
        codexRoute.setEnabled(payload.enabled);
        checkAutoConnect();
        break;
      case 'connectCodexServer':
        try { return await codexRoute.connect(payload); }
        finally { checkAutoConnect(); }
      case 'connectSeparateCodex': return await codexRoute.connect({}, { launch: true });
      case 'disconnectCodexServer': disconnectAI(); break;
      case 'forgetCodexPassword': codexRoute.forget(); checkAutoConnect(); break;
      case 'connectMain': return await connectAndLaunch(payload, true, 'main') || { ok: false, error: 'Подключение отменено.' };
      case 'connect': return await connectAndLaunch(payload) || { ok: false, error: 'Подключение отменено.' };
      case 'connectVSCode': return await connectAndLaunch(payload, false, 'vscode') || { ok: false, error: 'Подключение отменено.' };
      case 'connectDiscord': return await connectAndLaunch(payload, false, 'discord') || { ok: false, error: 'Подключение отменено.' };
      case 'repairVoice':
        if (quitting || !window || window.isDestroyed() || event.sender !== window.webContents ||
            event.senderFrame.url !== pathToFileURL(path.join(__dirname, 'index.html')).href ||
            Object.keys(payload).length || !voice?.serviceIssue?.repairable || voice.serviceIssue.busy || voice.job) {
          return { ok:false, error:'Восстановление сейчас недоступно.' };
        }
        await voice.repairService();
        return { ok:true };
      case 'disconnect': disconnect(); break;
      case 'refresh': await refreshUsage(); break;
      case 'openLogs': {
        log({ component: 'diagnostics', event: 'open-log' });
        try {
          const message = await shell.openPath(diagnostics.file);
          if (message) {
            const fallback = await shell.openPath(diagnostics.directory);
            if (fallback) return { ok: false, error: 'Не удалось открыть журнал. Нажми «Скопировать диагностику».' };
          }
          return { ok: true };
        } catch {
          log({ component: 'diagnostics', event: 'open-log-failed' });
          return { ok: false, error: 'Не удалось открыть журнал. Нажми «Скопировать диагностику».' };
        }
      }
      case 'copyDiagnostics': {
        try {
          clipboard.writeText(diagnostics.report({ version: state.version, platform: process.platform, arch: process.arch,
            connection: state.connection, status: state.statusText, error: state.error, usageStatus: state.usage.status }));
          return { ok: true };
        } catch { return { ok: false, error: 'Буфер обмена недоступен. Нажми «Открыть логи».' }; }
      }
      case 'saveSettings': {
        const patch = {};
        for (const key of ['showWidget', 'autoConnect', 'autoDiscord', 'launchAtLogin']) if (typeof payload[key] === 'boolean') patch[key] = payload[key];
        if (['light', 'dark'].includes(payload.theme)) patch.theme = payload.theme;
        if ((patch.autoConnect && !canAutoConnect()) || (patch.autoDiscord && !store.hasPassword())) throw new Error('Сначала сохрани пароль нужного VPS при подключении.');
        if ('launchAtLogin' in patch) {
          if (process.platform !== 'win32') throw new Error('Автозапуск доступен в Windows-сборке.');
          app.setLoginItemSettings({ openAtLogin: patch.launchAtLogin, path: process.execPath, args: ['--background'] });
        }
        store.save(patch); applyWidget(); break;
      }
      case 'showWidget': store.save({ showWidget: true }); applyWidget(); notch.reveal(); break;
      case 'forgetPassword': store.forget(codexRoute.enabled); sessionPassword = ''; break;
      case 'toggleWidgetPinned':
      case 'collapseWidget':
      case 'widgetDrag': notch.action(event.sender, name, payload); break;
      case 'openTask': {
        if (typeof payload.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(payload.id) ||
            !state.tasks.items.some(task => task.id === payload.id)) return { ok: false, error: 'Задача больше не отображается в панели.' };
        const url = codexProxy();
        if (!url) return { ok: false, error: 'Сначала подключите и откройте Codex.' };
        if (codexRoute.snapshot().server || codexRoute.enabled) {
          const paths = await discoverCodex(store.public());
          if (!await runningWithProxy(paths.desktopPath, url).catch(() => false) || url !== codexProxy()) {
            return { ok: false, error: 'Открой Codex через выбранный VPS в Компаньоне.' };
          }
        }
        try { await shell.openExternal('codex://threads/' + encodeURIComponent(payload.id)); }
        catch { return { ok: false, error: 'Не удалось открыть чат в Codex.' }; }
        break;
      }
      case 'chooseDesktop':
      case 'chooseCli': {
        const choice = await dialog.showOpenDialog(window, { title: name === 'chooseDesktop' ? 'Выбери приложение Codex (ChatGPT.exe)' : 'Выбери служебный codex.exe',
          properties: ['openFile'], filters: [{ name: 'Приложение Windows', extensions: ['exe'] }] });
        if (!choice.canceled && choice.filePaths[0]) store.save({ [name === 'chooseDesktop' ? 'desktopPath' : 'cliPath']: choice.filePaths[0] });
        break;
      }
      case 'hide': window.hide(); break;
      case 'show': showWindow(); break;
      case 'quit': app.quit(); break;
      default: throw new Error('Неизвестное действие.');
    }
    broadcast(); return { ok: true };
  } catch (error) {
    if (['sitesRead','sitesSave','sitesCheck','sitesRefresh'].includes(name))
      return { ok:false, error: error.message || 'Проверь настройки сайтов.' };
    if (name === 'repairVoice') return { ok:false, error:'Не удалось запустить восстановление службы.' };
    if (['saveCisco', 'forgetCisco', 'connectCisco', 'disconnectCisco', 'refreshCisco', 'cancelCisco'].includes(name)) {
      log({ component: 'cisco', event: 'action-failed', code: error.code });
      return { ok: false, error: error.message || 'Действие Cisco не выполнено.' };
    }
    if (['probeCodexServer', 'configureCodexServer', 'enableCodexServer', 'forgetCodexPassword', 'connectCodexServer',
         'connectSeparateCodex', 'disconnectCodexServer', 'probeServer', 'configureServer'].includes(name)) {
      log({ component: 'server', event: 'wizard-failed', code: error.code });
      return { ok: false, error: error.message || 'Настройка сервера не выполнена.' };
    }
    showError(error); return { ok: false, error: state.error };
  }
}

function canAutoConnect() {
  const route = codexRoute.snapshot();
  return route.enabled ? Boolean(route.server?.prepared && route.hasPassword) : store.hasPassword();
}
function checkAutoConnect() {
  if (store.public().autoConnect && !canAutoConnect()) store.save({ autoConnect: false });
  broadcast();
}
async function restoreConnections(restore) {
  const prefs = store.public();
  const separate = codexRoute.enabled;
  let launch = !restore && prefs.autoConnect;
  const autoConnect = launch;
  if (launch) {
    await checkApps();
    if (apps.codexOpen || await guardWarning()) launch = false;
  }
  discordStartupPending = !restore && prefs.autoDiscord && prefs.server?.prepared && store.hasPassword();
  const dedicated = separate && (restore || autoConnect) && canAutoConnect()
    ? codexRoute.connect({}, { launch, retry: true }).catch(() => {}) : null;
  // Only a Cisco network change requires serializing the two connections.
  if (dedicated && launch && ciscoStore.public().connectBeforeCodex) await dedicated;
  if (!quitting && store.hasPassword() && (restore || discordStartupPending || (autoConnect && !separate))) {
    await connectAndLaunch({ remember: true }, separate || !launch, separate ? 'main' : 'codex');
  }
  await dedicated;
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', showWindow);
  app.whenReady().then(() => {
    diagnostics = new Diagnostics(path.join(app.getPath('userData'), 'logs'));
    mini = new MiniStore(app.getPath('userData'));
    quality = new Quality({ file: diagnostics.file, changed: broadcast, routes: () => ({
      main: state.connection === 'connected' ? tunnel : null, ai: codexRoute?.ready ? codexRoute.tunnel : null
    }) });
    quality.start();
    log({ component: 'app', event: 'start', version: app.getVersion(), platform: process.platform, arch: process.arch, osRelease: os.release(), electron: process.versions?.electron, node: process.versions?.node });
    store = new SettingsStore(app.getPath('userData'), safeStorage);
    codexRoute = new CodexRoute({
      store: new CodexProfileStore(app.getPath('userData'), safeStorage),
      changed: dedicatedChanged, launch: openCodex, protect: password => diagnostics?.protect(password),
      autoRetry: () => mini.values.autoAI, canRetry: () => !quitting && !ciscoBusy && !ciscoToggleBusy, log,
      beforeLaunch: async signal => {
        if (!ciscoStore.public().connectBeforeCodex) return false;
        await runCisco('connect', signal);
        return true;
      }
    });
    lastMode = codexRoute.enabled;
    sites = new SiteRouter({
      dir: app.getPath('userData'), safeStorage, ports: { main:SERVER.localPort, ai:SERVER.localPort+1 },
      connection: () => ({
        main: state.connection === 'connected', ai: codexRoute.ready, cisco: state.cisco.status,
        disconnected: state.connection === 'disconnected' &&
          (!codexRoute.enabled || codexRoute.connection === 'disconnected')
      }),
      changed: () => { if (!quitting) broadcast(); }, log
    });
    ciscoStore = new CiscoStore(app.getPath('userData'), safeStorage);
    if (process.platform === 'win32' && store.public().launchAtLogin && !process.argv.includes('--restore-proxy')) {
      app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: ['--background'] });
    }
    if (ciscoStore.loadError) state.cisco = { status: 'error', statusText: 'Проверь настройки Cisco', error: ciscoStore.loadError };
    applyServer();
    voice = new Voice({ changed: () => { if (!quitting) broadcast(); }, log, resources: process.resourcesPath, appData: app.getPath('appData') });
    state.error = store.loadError || null;
    Menu.setApplicationMenu(null);
    window = secureWindow({ width: 406, height: 307, frame: false, resizable: false, maximizable: false, fullscreenable: false,
      transparent: !nativeGlass(), backgroundColor: '#00000000', ...(nativeGlass() ? {backgroundMaterial: mini.values.glass ? 'acrylic' : 'none'} : {}), show: false, icon: path.join(__dirname, '../assets/icon.ico') }, 'index.html');
    window.on('show', paintMainWindow);
    window.on('restore', paintMainWindow);
    window.on('hide', endMainPaint);
    window.on('minimize', endMainPaint);
    window.once('ready-to-show', () => { if (!process.argv.includes('--background')) showWindow(); });
    window.on('close', event => { if (!quitting) { event.preventDefault(); window.hide(); } });
    tray = new Tray(path.join(__dirname, '../assets/tray.png'));
    notch = new NotchController({ screen, createWindow: secureWindow,
      preferences: () => store.public().widgetDisplays || {},
      save: (id, value) => store.save({ widgetDisplays: { ...store.public().widgetDisplays, [id]: value } }),
      changed: broadcast, contextMenu: panelContextMenu, onError: showError,
      clock: { setInterval, clearInterval, setTimeout, clearTimeout, now: Date.now } });
    tray.on('click', showWindow); tray.on('double-click', showWindow); updateTray(); applyWidget();
    for (const event of ['display-metrics-changed', 'display-removed', 'display-added']) screen.on(event, () => notch.syncDisplays());
    taskCatalog = new TasksCatalog({ codexHome: process.env?.CODEX_HOME || path.join(os.homedir(), '.codex') });
    refreshTasks(); taskTimer = setInterval(refreshTasks, 2000);
    void voice.checkService();
    window.on('focus', () => { void voice.checkService(10000); void checkApps(); });
    statusTimer = setInterval(() => { if (window?.isVisible?.()) void checkApps(); }, 7000);
    powerMonitor.on('resume', () => { void voice.checkService(); if (codexProxy()) refreshUsage(); refreshCisco(); if(sites.enabled) void sites.refresh(true); });
    ipcMain.handle('companion:get-state', event => { authorize(event); return snapshot(event.sender); });
    ipcMain.handle('companion:action', handleAction);
    refreshCisco(); ciscoTimer = setInterval(refreshCisco, 30000);
    if (process.platform === 'win32' && !globalShortcut.register('Super+Alt+V', toggleCisco)) {
      ciscoShortcutError = 'Не удалось зарегистрировать Win+Alt+V: сочетание занято другой программой.';
      log({ component: 'cisco', event: 'shortcut-registration-failed' }); broadcast();
    } else log({ component: 'cisco', event: 'shortcut-registered' });
    sites.start(process.argv.includes('--enable-sites') && codexRoute.enabled && store.hasPassword());
    restoreConnections(process.argv.includes('--restore-proxy')).catch(showError);
  }).catch(error => { log({ component: 'app', event: 'startup-failed', message: error.message }); dialog.showErrorBox('Companion Mini Public', 'Не удалось запустить приложение. Распакуй весь архив в отдельную папку и повтори.'); app.quit(); });
}
app.on('window-all-closed', () => {});
app.on('will-quit', () => globalShortcut?.unregisterAll());
app.on('before-quit', event => {
  if (stoppingSites) { event?.preventDefault(); return; }
  if (quitting) return;
  quitting = true;
  endMainPaint();
  log({ component:'app', event:'quit' });
  const wait = sites?.needsShutdown && event?.preventDefault;
  if (wait) { event.preventDefault(); stoppingSites=true; }
  const restored = sites?.stop();
  clearInterval(statusTimer); quality?.stop(); codexRoute?.disconnect(); voice?.stop();
  ++operation; operationAbort?.abort(); cancelCisco(); probeAbort?.abort(); pendingServer = null;
  usageAbort?.abort(); clearTimeout(retryTimer); clearInterval(usageTimer); clearInterval(taskTimer);
  clearInterval(ciscoTimer); notch?.dispose(); tunnel.stop(); sessionPassword = '';
  if (wait) void restored.finally(()=>{ stoppingSites=false; app.quit(); });
});
