'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, safeStorage, screen, dialog, powerMonitor, shell, clipboard, globalShortcut } = require('electron');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { Tunnel, verifyProxy, SERVER } = require('./tunnel.cjs');
const { LocalProxy, normalizeLocalProxy } = require('./local-proxy.cjs');
const {SystemPac}=require('./system-pac.cjs');
const {checkSites,selectedSites}=require('./check-sites.cjs');
let systemPac,checkingSites=false;
let pendingPacRestore=process.argv.includes('--restore-pac');
const { SERVICE_GROUPS, normalizeBrowserRoutes, probeLocalPort, openPersonalBrowser } = require('./browser-routes.cjs');
const { serverAddress, serverProfile, fingerprint } = require('./server-profile.cjs');
const { probeHost, prepareServer } = require('./provision.cjs');
const { SettingsStore } = require('./settings.cjs');
const { createBackend, proxyEnvironment } = require('./codex.cjs');
const { findVSCode, launchVSCode } = require('./vscode.cjs');
const { launchTelemost, findTelemost, openContactAndFocus } = require('./telemost.cjs');
const {launchOrFocus,queryWindow}=require('./app-launch.cjs');
const {DashboardStore,validateAppPath,SystemMetrics}=require('./dashboard.cjs');
const {contactLinks,contactCallAvailable}=require('./contact-widget.cjs');
const {readDotFeed,dotLink,dotHomeLink,openDotInDesktop}=require('./dot-feed.cjs');
const {WorkInbox}=require('./work-inbox.cjs');
const {CalendarService}=require('./calendar.cjs');
let contactVideoAvailable=false;
let dashboardStore,workInbox,calendarService,dashboardMetrics,metricsTimer,calendarTimer,lastCalendarCheck=0,meetingAlert=null,meetingQueue=[],previousAlwaysOnTop=false,launcherEditSnapshot=null,widgetEditSnapshot=null;
function alertPublic(){return meetingAlert?{id:meetingAlert.id,title:meetingAlert.title,start:meetingAlert.start,canJoin:!!meetingAlert.link}:null;}
function clearMeetingAlert(){if(!meetingAlert)return;meetingAlert=null;if(window&&!window.isDestroyed()){window.setAlwaysOnTop(previousAlwaysOnTop);window.flashFrame(false);}broadcast();}
function showMeetingAlert(e){if(!window||window.isDestroyed())return;meetingAlert=e;previousAlwaysOnTop=window.isAlwaysOnTop();window.setAlwaysOnTop(true,'screen-saver');window.show();window.focus();window.flashFrame(true);broadcast();}
function hideForApplication(){if(!window||window.isDestroyed())return;if(meetingAlert){window.setAlwaysOnTop(false);window.flashFrame(false);}window.hide();}
function notifyDue(){if(quitting||!calendarService)return;if(meetingAlert&&Date.now()>Date.parse(meetingAlert.start)+120000)clearMeetingAlert();meetingQueue.push(...calendarService.urgentReminders());meetingQueue=meetingQueue.filter(e=>Date.now()<Date.parse(e.start)+120000);if(!meetingAlert&&meetingQueue.length)showMeetingAlert(meetingQueue.shift());for(const e of calendarService.reminders()){try{const N=require('electron').Notification;if(N.isSupported())new N({title:'Скоро встреча',body:e.title+' · '+new Date(e.start).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'})}).show();}catch{}}}
function currentDot(){return readDotFeed(path.join(app.getPath('userData'),'inbox'));}
function currentWork(dot=currentDot()){return workInbox?.snapshot(state.tasks.items||[],dot)||{active:[],notifications:[],unread:0,localStatus:'loading',dotStatus:dot.status};}
function dashboardState(){const dot=currentDot();return {...(dashboardStore?.public()||{}),calendar:calendarService?.public()||{configured:false,status:'unconfigured',events:[],minutes:10},metrics:dashboardMetrics?.public()||{cpu:null,memory:null},meetingAlert:alertPublic(),contactCallAvailable:contactVideoAvailable,dot,work:currentWork(dot)};}
function dashboardInit(){dashboardStore=new DashboardStore(app.getPath('userData'));workInbox=new WorkInbox(app.getPath('userData'));calendarService=new CalendarService(app.getPath('userData'),safeStorage);dashboardMetrics=new SystemMetrics();contactVideoAvailable=contactCallAvailable();}
function calendarTick(){if(quitting||!calendarService)return;notifyDue();if(calendarService.account&&Date.now()-lastCalendarCheck>=120000&&!calendarService.busy){lastCalendarCheck=Date.now();void calendarService.refresh().then(()=>{broadcast();notifyDue();}).catch(()=>{});}}
const { Diagnostics } = require('./diagnostics.cjs');
const { TasksCatalog } = require('./tasks.cjs');
const { CiscoStore } = require('./cisco-store.cjs');
const { createCiscoBackend } = require('./cisco.cjs');

app.setName('Codex Companion Public');
const appId = 'org.example.codex-companion.public';
app.setAppUserModelId(appId);
app.setPath('userData', path.join(app.getPath('appData'), 'Codex Companion Public'));
app.setPath('sessionData', app.getPath('userData'));
function windowIcon() {
  return require('electron').nativeImage.createFromPath(path.join(__dirname, '../assets/neutral.png'));
}
function applyWindowsIdentity(win) {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  win.setAppDetails({
    appId, appIconPath: process.execPath, appIconIndex: 0,
    relaunchCommand: '"' + process.execPath + '"', relaunchDisplayName: 'Codex Companion'
  });
}
let window, tray, store, quitting = false, sessionPassword = '';
let operation = 0, busy = false, usageBusy = false, usageTimer, retryTimer, retries = 0;
let operationAbort, usageAbort;
let proxyHealthTimer, proxyHealthBusy=false, autoLaunchPending=false;
let taskCatalog, taskTimer, tasksBusy = false;
let probeAbort, pendingServer;
let ciscoStore, ciscoAbort, ciscoPollAbort, ciscoTimer, ciscoBusy = false, ciscoGeneration = 0;
let ciscoToggleBusy = false, ciscoShortcutError = '';
let diagnostics;
const log = event => diagnostics?.write({ operation, ...event });
const { discoverCodex, launchCodex, readUsage } = createBackend({ log });
const ciscoBackend = createCiscoBackend({ log, shouldOpenClient: () => !!store?.public().openCiscoWindow });
process.on?.('uncaughtExceptionMonitor', error => log({ component: 'app', event: 'uncaught-exception', code: error.code, message: error.message }));
const tunnel = new Tunnel();
const localProxy = new LocalProxy();
const { AwgEngine } = require('./awg-engine.cjs');
const { RoomStore, RoomService } = require('./rooms.cjs');
let roomService, roomTimer, roomDebounce;
async function refreshRooms(auto=false,listAudio=true){if(quitting||!roomService||roomService.busy)return; await roomService.refresh({auto,listAudio});if(!quitting)broadcast();}
function roomDisplayChanged(){if(quitting)return;clearTimeout(roomDebounce);roomDebounce=setTimeout(()=>void refreshRooms(true,true),1300);}
const awg = new AwgEngine();
const usesAwg = () => store?.public().connectionMode === 'awg';
const usesLocal = () => ['local','awg'].includes(store?.public().connectionMode);
const activeProxyUrl = () => usesLocal() ? localProxy.proxyUrl : tunnel.proxyUrl;
const canConnect = () => usesLocal() || store.hasPassword() || Boolean(sessionPassword);
const state = {
  connection: 'disconnected', statusText: 'Готов к подключению', error: null,
  settings: {}, hasPassword: false, usage: { status: 'empty', data: null, error: null },
  localProxyHealth: {status:'checking',port:null}, browserGroups: SERVICE_GROUPS.map(({id,label,domains})=>({id,label,domains})),
  proxyIp: null, version: app.getVersion(), launching: false, platform: process.platform, tasks: { status: 'loading', items: [] },
  cisco: { status: 'idle', statusText: 'Cisco не проверен', error: null }
};

async function refreshLocalProxyHealth() {
  if (!store || quitting || proxyHealthBusy) return;
  if (!usesLocal()) {
    if (state.localProxyHealth.status !== 'inactive') { state.localProxyHealth = {status:'inactive',port:null}; broadcast(); }
    return;
  }
  const port = store.public().localProxy.port;
  proxyHealthBusy = true;
  try {
    const reachable = (!usesAwg() || awg.running) && await probeLocalPort(port);
    if (quitting || !usesLocal() || store.public().localProxy.port !== port) return;
    const status=reachable?'available':'unavailable';
    if(!reachable && usesAwg() && state.connection==='connected'){localProxy.stop();pauseUsage();state.connection='error';state.proxyIp=null;state.error='Amnezia Premium: соединение остановлено.';state.statusText='Прокси отключён';broadcast();}
    if(!reachable && systemPac?.active){try{systemPac.disable();}catch(error){log({component:'system-pac',event:'restore-failed',message:error.message});}broadcast();}
    if (state.localProxyHealth.status!==status || state.localProxyHealth.port!==port) {
      state.localProxyHealth={status,port}; broadcast();
    }
    if (reachable && pendingPacRestore) void restoreOnUpgrade();
    if (reachable && systemPac?.offline) void resumeCorporatePac();
    if (reachable && autoLaunchPending && store.public().autoConnect && !busy && !ciscoBusy && !ciscoToggleBusy && state.connection==='disconnected') {
      autoLaunchPending=false;
      connectAndLaunch({remember:true}).catch(showError);
    }
  } finally {proxyHealthBusy=false;}
}
function snapshot(sender) {
  return { ...state, ...(sender===window?.webContents?{dashboard:dashboardState()}:{}), rooms:roomService?.snapshot()||{profiles:[],current:null,devices:[],saved:{}}, awgConfigured:awg.configured, awgRunning:awg.running, checkableSites:selectedSites(store.public().browserRoutes), nativeGlass:nativeGlass(), systemPacActive:Boolean(systemPac?.active), systemPacOffline:Boolean(systemPac?.offline), settings: store.public(), hasPassword: store.hasPassword(), serverFingerprint: fingerprint(store.public().server.hostKey),
    cisco: { ...state.cisco, ...ciscoStore?.public(), error: state.cisco.error || ciscoShortcutError || null, busy: busy || ciscoBusy || ciscoToggleBusy } };
}
function cancelCisco() {
  ++ciscoGeneration; ciscoAbort?.abort(); ciscoAbort = null;
  ciscoPollAbort?.abort(); ciscoPollAbort = null;
  if (ciscoBusy) state.cisco = { status: 'idle', statusText: 'Действие Cisco отменено', error: null };
  ciscoBusy = false;
}
async function restoreOnUpgrade(){
  if(!pendingPacRestore||quitting||state.pacUpdating||!usesLocal()||!['connected','disconnected'].includes(state.cisco.status))return;
  pendingPacRestore=false;
  if(systemPac.active)return;
  state.pacUpdating=true;
  broadcast();
  try{
    const {browserRoutes,localProxy}=store.public();
    if(localProxy.protocol!=='http'||!await probeLocalPort(localProxy.port)||quitting)return;
    if(!require('./network-policy.cjs').restoreUrl || systemPac.os.read().url!==require('./network-policy.cjs').restoreUrl){
      state.pacNotice='Адрес PAC в Windows изменён. Системный прокси не включён.';return;
    }
    await systemPac.enable(browserRoutes,localProxy,require('./network-policy.cjs').restoreUrl);
    log({component:'system-pac',event:'restored',active:systemPac.active,offline:systemPac.offline});
  }catch(error){state.pacNotice='Не удалось восстановить системный прокси. Проверь соединение и включи его снова.';log({component:'system-pac',event:'restore-failed',code:error.code});}
  finally{state.pacUpdating=false;if(!quitting)broadcast();}
}
async function resumeCorporatePac() {
  if (quitting || state.pacUpdating || !systemPac?.offline || state.cisco.status !== 'connected') return;
  const {browserRoutes,localProxy} = store.public();
  state.pacUpdating = true;
  state.pacNotice = '';
  try {
    const pending = systemPac.resumeCorporate(browserRoutes,localProxy);
    broadcast();
    await pending;
    if (!systemPac.active) state.pacNotice = 'В Windows изменились настройки прокси. Проверь их перед подключением.';
  } catch (error) {
    state.pacNotice = 'Не удалось применить корпоративные правила. Проверь подключение и включи системный прокси снова.';
    log({component:'system-pac',event:'resume-failed',code:error.code});
  } finally {
    state.pacUpdating = false;
    if (!quitting) broadcast();
  }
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
  if (quitting || busy || ciscoBusy || ciscoToggleBusy) return;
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
          const messages = { checking: 'Проверяем Cisco…', connecting: 'Подключаем Cisco…', disconnecting: 'Отключаем Cisco…', username: 'Выполняем вход в Cisco…', password: 'Выполняем вход в Cisco…', totp: 'Вводим одноразовый код…', waitingCode: 'Ожидаем свежий одноразовый код…', waitingCisco:'Код передан. Ждём подтверждения Cisco…', postureUploadFailed:'Cisco не смог отправить результаты проверки устройства. Ждём ответ сервера…' };
          const message = messages[typeof update === 'string' ? update : update?.stage];
          if (message) { state.cisco.stage=typeof update==='string'?update:update.stage; state.cisco.statusText = message; broadcast(); }
        } });
    } else result = await ciscoBackend.disconnect({ cliPath: ciscoStore.public().cliPath, signal: abort.signal });
    if (generation !== ciscoGeneration || abort.signal.aborted) throw Object.assign(new Error('Действие Cisco отменено.'), { code: 'CISCO_CANCELLED' });
    state.cisco = { status: result.status, statusText: result.status === 'connected' ? 'Cisco подключён' : 'Cisco отключён', error: null };
    void resumeCorporatePac();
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
  tunnel.config = { ...SERVER, ...serverAddress(profile) };
  tunnel.hostKey = profile.hostKey;
}
function broadcast() {
  if (quitting) return;
  if (!quitting && window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('companion:state', snapshot(window.webContents));
  updateTray();
}
function updateTray() {
  if (quitting || !tray || tray.isDestroyed()) return;
  const primary = state.usage.data?.buckets.find(x => x.id === 'codex')?.primary ?? state.usage.data?.buckets[0]?.primary;
  const remaining = primary && state.usage.status === 'ready' ? `${primary.remaining}% осталось` : 'лимит не обновлён';
  tray.setToolTip(`Codex Companion ${state.version} · ${state.connection === 'connected' ? 'Подключён' : 'Нет подключения'} · ${remaining}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Открыть Codex Companion', click: showWindow },
    { label: state.connection === 'connected' ? 'Перезапустить Codex' : 'Подключить и открыть Codex', enabled: !busy && !ciscoBusy,
      click: () => { if (!canConnect()) showWindow(); else connectAndLaunch({ remember: store.public().rememberPassword }).catch(showError); } },
    { label: state.connection === 'connected' ? 'Открыть VS Code через прокси' : 'Подключить и открыть VS Code', enabled: !busy && !ciscoBusy && !ciscoToggleBusy,
      click: () => { if (state.connection !== 'connected' && !canConnect()) showWindow(); else connectAndLaunch({}, false, 'vscode').catch(showError); } },
    { label: 'Обновить лимиты', enabled: state.connection === 'connected' && !usageBusy, click: () => refreshUsage() },
    { label: state.cisco.status === 'connected' ? 'Отключить Cisco' : 'Подключить Cisco', enabled: !busy && !ciscoBusy,
      click: () => { if (!ciscoStore.public().configured && state.cisco.status !== 'connected') showWindow(); else runCisco(state.cisco.status === 'connected' ? 'disconnect' : 'connect').catch(() => {}); } },
    { label: 'Переключить Cisco · Win+Alt+V', enabled: !busy && !ciscoBusy && !ciscoToggleBusy, click: toggleCisco },
    { type: 'separator' },
    { label: 'Отключить', enabled: state.connection === 'connected' || busy, click: disconnect },
    { label: 'Выйти', click: () => app.quit() }
  ]));
}
function showError(error) {
  log({ component: 'app', event: 'action-error', code: error?.code, message: error?.message });
  // Only our own mapped messages reach this layer; no subprocess stderr or SSH payloads.
  state.error = error?.message || 'Действие не выполнено. Повтори попытку.';
  broadcast();
}
function nativeGlass() {
  return process.platform === 'win32' && Number(os.release().split('.')[2]) >= 22621;
}
function resizeMini(height) {
  if (!Number.isFinite(height) || !window || window.isDestroyed()) return;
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
function createMainWindow(){
  return secureWindow({ width:406, height:328, frame:false, resizable:false, maximizable:false, fullscreenable:false,
      transparent:!nativeGlass(), backgroundColor:'#00000000', ...(nativeGlass()?{backgroundMaterial:'acrylic'}:{}), show:false, icon:windowIcon() }, 'index.html');
}
function showWindow() { if (window && !window.isDestroyed()) { window.show(); window.focus(); } }
function secureWindow(options, file) {
  const win = new BrowserWindow({
    ...options,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false }
  });
  if (file === 'index.html') applyWindowsIdentity(win);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  win.webContents.on('did-finish-load', broadcast);
  win.webContents.on('did-fail-load', (_event, code, description) => log({ component: 'ui', event: 'load-failed', code, description }));
  win.webContents.on('render-process-gone', (_event, details) => log({ component: 'ui', event: 'process-gone', reason: details.reason, exitCode: details.exitCode }));
  win.loadFile(path.join(__dirname, file));
  return win;
}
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
      broadcast();
    }
  }
}
function authorize(event) {
  const allowed = [window].filter(x => x && !x.isDestroyed() && !x.webContents.isDestroyed());
  const urls = ['index.html'].map(file => pathToFileURL(path.join(__dirname, file)).href);
  if (!allowed.some(x => x.webContents === event.sender) || event.senderFrame !== event.sender.mainFrame || !urls.includes(event.senderFrame.url)) {
    throw new Error('Недопустимый источник запроса.');
  }
}
function pauseUsage() {
  clearTimeout(usageTimer); usageTimer = null;
  const previous = usageAbort; usageAbort = null; previous?.abort(); usageBusy = false;
  state.usage.status = state.usage.data ? 'stale' : 'empty';
  state.usage.cached = false;
  state.usage.error = null;
}
// Manual refresh replaces the pending poll. Retry a transient error only once.
async function refreshUsage(retry = false) {
  if (usageBusy || state.connection !== 'connected') return;
  clearTimeout(usageTimer); usageTimer=null;
  let retrySoon=false;
  usageBusy = true;
  const abort = new AbortController(); usageAbort = abort;
  const generation = operation;
  state.usage.status = 'loading'; state.usage.error = null; broadcast();
  log({ component: 'usage', event: 'refresh-start' });
  try {
    const paths = await discoverCodex(store.public());
    if (!paths.cliPath) throw new Error('Не найден служебный файл Codex. Укажи codex.exe в настройках.');
    if (abort.signal.aborted) return;
    const data = await readUsage({ cliPath: paths.cliPath, proxyUrl: activeProxyUrl(), bypassCorporate: usesLocal(), signal: abort.signal });
    if (generation !== operation || usageAbort !== abort || state.connection !== 'connected') return;
    state.usage = { status: 'ready', data, error: null };
    log({ component: 'usage', event: 'refresh-success', bucketCount: data.buckets.length });
  } catch (error) {
    if (generation !== operation || usageAbort !== abort) return;
    const age = Date.now() - new Date(state.usage.data?.fetchedAt).getTime();
    const transient = ['USAGE_FAILED','USAGE_TIMEOUT','PROCESS_TIMEOUT'].includes(error.code);
    retrySoon = transient && !retry;
    state.usage.cached = !!state.usage.data;
    state.usage.status = !state.usage.data ? 'error' :
      transient && age>=0 && age<180000 ? 'cached' : 'stale';
    state.usage.error = error.message;
    log({ component: 'usage', event: 'refresh-failed', code: error.code, message: error.message });
  } finally {
    if (usageAbort === abort) {
      usageAbort=null; usageBusy=false;
      if(!quitting && generation===operation && state.connection==='connected') {
        usageTimer=setTimeout(()=>void refreshUsage(retrySoon),retrySoon?8000:60000);
      }
      broadcast();
    }
  }
}
function startUsage() {
  clearTimeout(usageTimer);
  void refreshUsage();
}
async function connectAndLaunch(payload = {}, reconnectOnly = false, target = 'codex') {
  autoLaunchPending=false;
  if (busy || ciscoBusy || ciscoToggleBusy) return;
  if (process.platform !== 'win32' && !process.argv.includes('--development')) {
    throw new Error('Эта сборка предназначена для Windows 10/11.');
  }
  if (payload.password !== undefined && (typeof payload.password !== 'string' || payload.password.length > 4096)) throw new Error('Проверь введённый пароль.');
  const localMode = usesLocal();
  const isVSCode = target === 'vscode';
  const reuseTunnel = !localMode && isVSCode && state.connection === 'connected';
  const password = localMode || reuseTunnel ? '' : payload.password || sessionPassword || store.reveal();
  if (!localMode && !reuseTunnel && !password) throw new Error('Введи пароль VPS, чтобы подключиться.');
  if (password) diagnostics?.protect(password);
  const remember = payload.remember === undefined ? store.public().rememberPassword : payload.remember === true;
  busy = true; clearTimeout(retryTimer);
  operationAbort?.abort();
  if (!reuseTunnel) pauseUsage();
  operationAbort = new AbortController();
  const abort = operationAbort;
  const generation = reuseTunnel ? operation : ++operation;
  log({ component: 'connection', event: 'start', reconnectOnly });
  state.error = null; state.launching = !reconnectOnly; state.launchTarget = target;
  try {
    const executable = isVSCode ? await findVSCode() : null;
    if (generation !== operation) return;
    if (!reconnectOnly && !isVSCode && ciscoStore.public().connectBeforeCodex) {
      // A newly established Cisco connection can change routes. Reopen our own
      // SSH tunnel afterwards instead of letting its old socket abort this chain.
      tunnel.stop(); localProxy.stop(); state.connection = 'connecting'; state.proxyIp = null;
      state.statusText = 'Подключаем рабочий VPN…'; broadcast();
      await runCisco('connect', abort.signal);
      if (generation !== operation) return;
    }
    const profile = store.public().server;
    if (!localMode && profile.host === SERVER.host) throw Error('Укажите собственный VPS и подтвердите ключ SSH.');
    if (!localMode && !reuseTunnel && (!profile.prepared || payload.prepareServer === true)) {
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
    if (!reuseTunnel && (localMode || state.connection !== 'connected' || (payload.password && payload.password !== sessionPassword))) {
      state.connection = reconnectOnly ? 'reconnecting' : 'connecting'; state.statusText = localMode ? 'Проверяем локальный прокси…' : 'Подключаемся к VPS…'; broadcast();
      if (localMode) { tunnel.stop(); if(usesAwg()){state.statusText='Запускаем Amnezia Premium…';broadcast();await awg.start();if(generation!==operation){awg.stop();return;}} if (!localProxy.proxyUrl) await localProxy.connect(store.public().localProxy); }
      else { localProxy.stop(); await tunnel.connect(password); log({ component: 'ssh', event: 'authenticated' }); }
      if (generation !== operation) return;
      state.statusText = 'Проверяем подключение…'; broadcast();
      let ip;
      try { ip = await verifyProxy(activeProxyUrl(), null); } catch (error) {
        if (usesAwg()) throw new Error('Amnezia Premium: не удалось проверить интернет через туннель.');
        if (localMode) throw new Error('Локальный прокси не отвечает. Включи прокси в VPN-клиенте и проверь порт.');
        throw error;
      }
      if (generation !== operation) return;
      state.proxyIp = ip; state.connection = 'connected';
      log({ component: 'proxy', event: 'verified', ip });
    }
    if (!localMode && !reuseTunnel) {
      sessionPassword = password;
      if (remember) store.remember(password); else store.forget();
    }
    retries = 0;
    if (isVSCode) {
      state.statusText = 'Открываем VS Code через прокси…'; broadcast();
      const result = await launchVSCode({ executable, proxyUrl: activeProxyUrl(), bypassCorporate: usesLocal(),
        userData: path.join(app.getPath('userData'), 'VS Code'), signal: abort.signal });
      if (generation !== operation) return;
      state.statusText = 'VS Code открыт · подключение активно';
      log({ component: 'vscode', event: 'launch-success', pid: result.pid });hideForApplication();void queryWindow(executable,'focus',true);
    } else if (!reconnectOnly) {
      state.statusText = localMode ? 'Запускаем Codex через локальный прокси…' : 'Запускаем Codex через VPS…'; broadcast();
      const paths = await discoverCodex(store.public());
      log({ component: 'codex', event: 'paths-discovered', desktopFound: Boolean(paths.desktopPath), cliFound: Boolean(paths.cliPath) });
      if (generation !== operation) return;
      if (!paths.desktopPath) throw new Error('Приложение Codex не найдено. Выбери ChatGPT.exe в настройках.');
      const result = await launchCodex({ desktopPath: paths.desktopPath, proxyUrl: activeProxyUrl(), bypassCorporate: usesLocal(), signal: abort.signal });
      if (generation !== operation) return;
      state.statusText = result.restarted ? 'Codex перезапущен · подключение активно' : 'Codex запущен · подключение активно';
      log({ component: 'codex', event: 'launch-success', pid: result.pid, restarted: result.restarted });
    } else state.statusText = 'Подключение восстановлено';
    if (!reuseTunnel) startUsage();
    return { ok: true };
  } catch (error) {
    if (generation !== operation) return;
    if (state.connection !== 'connected') { tunnel.stop(); localProxy.stop(); if(usesAwg()&&!systemPac?.active)awg.stop(); state.connection = 'error'; state.proxyIp = null; }
    state.error = error.message; state.statusText = state.connection === 'connected' ? `Туннель работает · ${isVSCode ? 'VS Code' : 'Codex'} не запущен` : 'Не удалось подключиться';
    if (!reuseTunnel && state.connection === 'connected') startUsage();
    log({ component: 'connection', event: 'failed', code: error.code, message: error.message, tunnelConnected: state.connection === 'connected' });
    if (reconnectOnly) scheduleReconnect();
    return { ok: false, error: state.error };
  } finally {
    if (generation === operation) { busy = false; state.launching = false; }
    broadcast();
  }
}
function scheduleReconnect() {
  clearTimeout(retryTimer);
  if (!sessionPassword || quitting || retries >= 5) return;
  if (ciscoBusy || ciscoToggleBusy) {
    state.connection = 'reconnecting'; state.statusText = 'Ждём завершения подключения Cisco…';
    retryTimer = setTimeout(scheduleReconnect, 1000);
    return;
  }
  const delay = Math.min(30000, 5000 * 2 ** retries++);
  log({ component: 'connection', event: 'retry-scheduled', attempt: retries, delayMs: delay });
  state.connection = 'reconnecting'; state.statusText = `Восстановим соединение через ${delay / 1000} сек.`;
  const attempt = () => {
    if (!sessionPassword || quitting) return;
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
  pauseUsage(); state.connection = 'error'; state.proxyIp = null; state.error = error.message;
  scheduleReconnect(); broadcast();
});
function disconnect() {
  autoLaunchPending=false;
  log({ component: 'connection', event: 'manual-disconnect' });
  probeAbort?.abort(); probeAbort = null; pendingServer = null;
  operationAbort?.abort();
  cancelCisco();
  ++operation; busy = false; state.launching = false; clearTimeout(retryTimer); pauseUsage(); tunnel.stop(); localProxy.stop();
  if(usesAwg()){try{systemPac?.disable();}catch(e){state.pacNotice='Не удалось восстановить исходный PAC.';}awg.stop();}
  sessionPassword = ''; state.connection = 'disconnected'; state.proxyIp = null; state.error = null; state.statusText = 'Подключение выключено'; broadcast();
}
async function handleAction(event, name, payload = {}) {
  authorize(event);
  if (name === 'miniSize') {
    if (event.sender !== window?.webContents || !Number.isFinite(payload?.height)) return {ok:false};
    resizeMini(payload.height);
    return {ok:true};
  }
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Некорректные параметры.');
    if (ciscoToggleBusy && ['saveCisco', 'forgetCisco', 'connectCisco', 'disconnectCisco', 'connect', 'connectVSCode', 'probeServer', 'configureServer'].includes(name)) {
      return { ok: false, error: 'Дождись завершения переключения Cisco.' };
    }
    if (['saveBrowserRoutes','enableSystemPac','saveTransport'].includes(name) && state.pacUpdating) {
      return {ok:false,error:'Дождись обновления корпоративных правил.'};
    }
    switch (name) {
      case 'openCiscoClient':
        if (event.sender !== window?.webContents || busy || ciscoBusy || ciscoToggleBusy) return { ok:false,error:'Дождись завершения операции Cisco.' };
        await ciscoBackend.openClient({cliPath:ciscoStore.public().cliPath});
        return {ok:true};
      case 'checkSites': {
        if (event.sender !== window?.webContents || checkingSites || state.pacUpdating) return {ok:false,error:'Дождись завершения проверки.'};
        checkingSites=true;
        try {
          const settings=store.public(), session=event.sender.session;
          const registered=systemPac.os.read();
          const applied=systemPac.active && registered.enabled===0 && registered.url===systemPac.backup?.expected;
          const rows=await checkSites({settings,choice:payload.choice,resolve:url=>session.resolveProxy(url)});
          log({component:'system-pac',event:'site-check',active:systemPac.active,applied,checks:rows.length,
            viaProxy:rows.filter(r=>r.route==='local').length,https:rows.filter(r=>r.status==='response').length});
          return {ok:true,rows,port:settings.localProxy.port,applied};
        } catch(e){ return {ok:false,error:'Проверка не завершена. Проверь сохранённые сайты и локальный HTTP-прокси.'}; }
        finally {checkingSites=false;}
      }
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
      case 'probeServer': {
        if (busy || ciscoBusy) return { ok: false, error: 'Дождись завершения подключения или нажми «Отключить».' };
        if (Object.keys(payload).some(key => !['host', 'port', 'username'].includes(key))) throw new Error('Для проверки ключа нужны только IP, SSH-порт и логин.');
        const address = serverAddress(payload);
        if (address.host === SERVER.host) throw Error('Укажите IP своего VPS.');
        probeAbort?.abort(); pendingServer = null;
        const abort = new AbortController(); probeAbort = abort;
        try {
          const result = await probeHost({ ...address, signal: abort.signal });
          if (probeAbort !== abort || abort.signal.aborted || quitting) return { ok: false, error: 'Проверка отменена.' };
          const profile = serverProfile({ ...address, hostKey: result.hostKey, prepared: false });
          const challenge = randomBytes(24).toString('hex');
          pendingServer = { profile, challenge, expiresAt: Date.now() + 5 * 60000 };
          return { ok: true, challenge, fingerprint: fingerprint(profile.hostKey) };
        } finally { if (probeAbort === abort) probeAbort = null; }
      }
      case 'configureServer': {
        if (busy || ciscoBusy) return { ok: false, error: 'Дождись завершения подключения или нажми «Отключить».' };
        if (!pendingServer || payload.challenge !== pendingServer.challenge || Date.now() > pendingServer.expiresAt) {
          return { ok: false, error: 'Проверка ключа истекла. Проверь сервер ещё раз.' };
        }
        const profile = pendingServer.profile;
        store.replaceServer(profile);
        pendingServer = null;
        disconnect(); applyServer(); broadcast();
        log({ component: 'server', event: 'profile-confirmed' });
        return { ok: true };
      }
      case 'connect': autoLaunchPending=false; return await connectAndLaunch(payload) || { ok: false, error: 'Подключение отменено.' };
      case 'connectVSCode': autoLaunchPending=false; return await connectAndLaunch(payload, false, 'vscode') || { ok: false, error: 'Подключение отменено.' };
      case 'disconnect': autoLaunchPending=false; disconnect(); break;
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
            connection: state.connection, status: state.statusText, error: state.error, usageStatus: state.usage.status, systemPac: {active:systemPac.active,offline:systemPac.offline, selected:store.public().browserRoutes.groups.length, ruTracker:store.public().browserRoutes.groups.includes('rutracker')}, ciscoStatus:state.cisco.status, localProxy:state.localProxyHealth }));
          return { ok: true };
        } catch { return { ok: false, error: 'Буфер обмена недоступен. Нажми «Открыть логи».' }; }
      }
      case 'saveBrowserRoutes': {
        const routes=normalizeBrowserRoutes(payload);
        store.save({browserRoutes:routes});
        if(systemPac?.active) await systemPac.enable(routes,store.public().localProxy);
        break;
      }
      case 'refreshSystemPac': {
        // The periodic health check can restore PAC or auto-launch Codex.
        // A manual refresh must never take either of those actions.
        const proxy = store.public().localProxy;
        const reachable = usesLocal() && (!usesAwg()||awg.running) && await probeLocalPort(proxy.port);
        const active = Boolean(systemPac?.active);
        const applied = active && systemPac.os.read().url === systemPac.backup?.expected;
        return { ok: true, reachable, active, applied };
      }
      case 'enableSystemPac': {
        state.pacNotice = '';
        if(!usesLocal())throw Error('Выбери локальный режим.');
        const proxy=store.public().localProxy;if(usesAwg()){await awg.start();try{await verifyProxy('http://127.0.0.1:'+proxy.port,null);}catch(e){if(state.connection!=='connected')awg.stop();throw Error('Amnezia Premium: нет доступа к интернету через туннель.');}}if(!await probeLocalPort(proxy.port))throw Error('Локальный прокси не отвечает.');
        await systemPac.enable(store.public().browserRoutes,proxy);
        if(typeof log==='function')log({component:'system-pac',event:'enabled',offline:systemPac.offline});break;
      }
      case 'disableSystemPac': {state.pacNotice = '';systemPac?.disable();if(typeof log==='function')log({component:'system-pac',event:'disabled'});break;}
      case 'openPersonalBrowser': {
        if(Object.keys(payload).some(k=>k!=='browser') || !['chrome','yandex'].includes(payload.browser))throw new Error('Неизвестный браузер.');
        if(!usesLocal()) throw new Error('Выбери локальный прокси в Companion.');
        await openPersonalBrowser(payload.browser, app.getPath('userData'), store.public().browserRoutes, store.public().localProxy);
        break;
      }
      case 'saveTransport': {
        if (busy || ciscoBusy || ciscoToggleBusy || ['connected','connecting','reconnecting'].includes(state.connection)) throw new Error('Сначала отключи подключение Companion.');
        if (Object.keys(payload).some(k => !['connectionMode','localProxy'].includes(k)) || !['vps','local','awg'].includes(payload.connectionMode)) throw new Error('Некорректный режим подключения.');
        const proxy = normalizeLocalProxy(payload.localProxy);
        if (proxy.port === 18900) throw new Error('18900 занят локальным прокси Companion. Выбери другой порт в VPN-клиенте.');
        if(payload.connectionMode==='awg'&&!awg.configured)throw Error('Конфигурация Amnezia Premium не установлена.');
        systemPac?.disable();
        awg.stop();
        store.save({connectionMode:payload.connectionMode,...(payload.connectionMode==='awg'?{}:{localProxy:proxy}),autoConnect:false});
        autoLaunchPending=false; state.localProxyHealth={status:'checking',port:proxy.port}; refreshLocalProxyHealth();
        localProxy.stop(); tunnel.stop(); state.connection='disconnected'; state.error=null; state.proxyIp=null; state.statusText='Режим сохранён';
        break;
      }
      case 'roomRefresh': {if(event.sender!==window?.webContents)return {ok:false,error:'Недоступно'};await refreshRooms(false,true);return {ok:true};}
      case 'roomApply': {if(event.sender!==window?.webContents||!roomService)return {ok:false,error:'Недоступно'};const task=roomService.apply(payload.name,payload.allowFallback===true);broadcast();const result=await task;broadcast();return result.confirmFallback?{ok:true,confirmFallback:true}:result;}
      case 'roomSaveMonitors': {if(event.sender!==window?.webContents||!roomService)return {ok:false,error:'Недоступно'};const task=roomService.saveMonitors(payload.name,payload.ids);broadcast();const result=await task;broadcast();return result;}
      case 'roomQuickAudio': {if(event.sender!==window?.webContents||!roomService)return {ok:false,error:'Недоступно'};const result=await roomService.quickAudio(payload.kind,payload.id);broadcast();return result;}
      case 'roomQuickMute': {if(event.sender!==window?.webContents||!roomService)return {ok:false,error:'Недоступно'};const result=await roomService.quickMute(payload.kind,payload.muted);broadcast();return result;}
      case 'roomQuickAudioProfile': {if(event.sender!==window?.webContents||!roomService)return {ok:false,error:'Недоступно'};const result=await roomService.quickAudioProfile(payload.name);broadcast();return result;}
      case 'roomSave': {if(event.sender!==window?.webContents||!roomService)return {ok:false,error:'Недоступно'};const task=roomService.save(payload.name,{input:payload.input,output:payload.output});broadcast();const result=await task;broadcast();return result;}
      case 'launcherEditBegin': case 'launcherEditCommit': case 'launcherEditCancel': case 'dashboardOpenDot': case 'dashboardOpenWork': case 'dashboardRefreshWork': case 'dashboardWidgetEditBegin': case 'dashboardWidgetEditCommit': case 'dashboardWidgetEditCancel': case 'dashboardGroupApp': case 'dashboardReorderFolder': case 'dashboardRenameFolder': case 'dashboardUngroupApp': case 'dashboardDissolveFolder': case 'dashboardWidgetStyle': case 'dashboardAppColumns': case 'dashboardColumns': case 'dashboardAddWidget': case 'dashboardRemoveWidget': case 'dashboardMoveWidget': case 'dashboardReorderWidget': case 'dashboardResizeWidget': case 'dashboardConfigureWidget': case 'dashboardWidgetAppearance': case 'dashboardCatalogAppearance': case 'dashboardForgetImport': case 'dashboardImport': case 'dashboardAddApp': case 'dashboardLaunchApp': case 'dashboardOpenContact': case 'dashboardRenameApp': case 'dashboardRemoveApp': case 'calendarConnect': case 'calendarConnectIcal': case 'calendarRefresh': case 'calendarMinutes': case 'calendarForget': case 'calendarOpen': case 'calendarHelp': case 'calendarIcalHelp': case 'calendarJoin': case 'calendarOpenEvent': case 'calendarDismiss': case 'calendarUrgent': {
        if(event.sender!==window?.webContents||!dashboardStore)return {ok:false,error:'Недоступно'};
        const f=require('node:fs');const allowed=Object.keys(payload||{});const exact=keys=>{if(allowed.some(k=>!keys.includes(k)))throw Error('Некорректные параметры.');};
        switch(name){
          case 'launcherEditBegin':{exact([]);if(!launcherEditSnapshot){const st=store.public();launcherEditSnapshot={tileOrder:st.tileOrder,hiddenTiles:st.hiddenTiles,folders:dashboardStore.public().folders};}break;}
          case 'launcherEditCommit':exact([]);launcherEditSnapshot=null;break;
          case 'launcherEditCancel':{exact([]);if(launcherEditSnapshot){const snapshot=launcherEditSnapshot;dashboardStore.restoreFolders(snapshot.folders);store.save({tileOrder:snapshot.tileOrder,hiddenTiles:snapshot.hiddenTiles});launcherEditSnapshot=null;}break;}
          case 'dashboardRefreshWork':exact([]);if(workInbox)workInbox.last=0;await refreshTasks();broadcast();break;
          case 'dashboardOpenWork':{exact(['id']);if(typeof payload.id!=='string'||payload.id.length>180)throw Error('Некорректная задача.');const dot=currentDot(),feed=currentWork(dot),row=[...feed.active,...feed.notifications].find(r=>r.actionId===payload.id);if(!row)throw Error('Задача или уведомление недоступны.');let url;if(row.kind==='Dot'){url=row.messageId?dotLink(dot,row.messageId):dotHomeLink(dot);}else{const id=row.threadId||row.id;if(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))url='codex://threads/'+encodeURIComponent(id);}if(!url)throw Error('Нет доступной ссылки на задачу.');if(row.kind==='Dot'){const native=await openDotInDesktop(url,{env:proxyEnvironment(process.env,activeProxyUrl(),usesLocal())});log({component:'dot',event:'desktop-deeplink',native});if(!native)await shell.openExternal(url);}else await shell.openExternal(url);if(feed.notifications.includes(row))workInbox.markSeen(row.id);break;}
          case 'dashboardOpenDot':{exact(['id']);const url=dotLink(currentDot(),payload.id);if(!url)throw Error('Уведомление Dot недоступно.');if(!await openDotInDesktop(url,{env:proxyEnvironment(process.env,activeProxyUrl(),usesLocal())}))await shell.openExternal(url);break;}
          case 'dashboardWidgetEditBegin':exact([]);if(!widgetEditSnapshot)widgetEditSnapshot=dashboardStore.public().layout;break;
          case 'dashboardWidgetEditCommit':exact([]);widgetEditSnapshot=null;break;
          case 'dashboardWidgetEditCancel':exact([]);if(widgetEditSnapshot){dashboardStore.restoreLayout(widgetEditSnapshot);widgetEditSnapshot=null;}break;
          case 'dashboardGroupApp':{exact(['source','target']);dashboardStore.groupApps(payload.source,payload.target);break;}
          case 'dashboardReorderFolder':exact(['id','from','to']);dashboardStore.reorderFolder(payload.id,payload.from,payload.to);break;
          case 'dashboardRenameFolder':exact(['id','label']);dashboardStore.renameFolder(payload.id,payload.label);break;
          case 'dashboardUngroupApp':exact(['id','member']);dashboardStore.ungroupApp(payload.id,payload.member);break;
          case 'dashboardDissolveFolder':exact(['id']);dashboardStore.dissolveFolder(payload.id);break;
          case 'dashboardWidgetStyle':exact(['style']);dashboardStore.setWidgetStyle(payload.style);break;
          case 'dashboardAppColumns':exact(['columns']);dashboardStore.setAppColumns(payload.columns);break;
          case 'dashboardColumns':exact(['columns']);dashboardStore.setColumns(payload.columns);break;
          case 'dashboardAddWidget':exact(['widget','contactUrl']);dashboardStore.addWidget(payload.widget,payload.contactUrl);break;
          case 'dashboardRemoveWidget':exact(['id']);dashboardStore.removeWidget(payload.id);break;
          case 'dashboardMoveWidget':exact(['id','delta']);dashboardStore.moveWidget(payload.id,payload.delta);break;
          case 'dashboardReorderWidget':exact(['from','to','rowBreak']);dashboardStore.reorderWidget(payload.from,payload.to,payload.rowBreak);break;
          case 'dashboardResizeWidget':exact(['id','size']);dashboardStore.resizeWidget(payload.id,payload.size);break;
          case 'dashboardCatalogAppearance':exact(['id','appearance']);dashboardStore.setCatalogAppearance(payload.id,payload.appearance);break;
          case 'dashboardWidgetAppearance':exact(['id','appearance','size']);dashboardStore.setWidgetAppearance(payload.id,payload.appearance,payload.size);break;
          case 'dashboardConfigureWidget':exact(['id','config']);dashboardStore.configureWidget(payload.id,payload.config);break;
          case 'dashboardForgetImport':exact(['id']);dashboardStore.forgetImport(payload.id);break;
          case 'dashboardImport':{exact([]);const choice=await dialog.showOpenDialog(window,{title:'Импорт виджета Companion',properties:['openFile'],filters:[{name:'Описание виджета JSON',extensions:['json']}]});if(choice.canceled)break;const file=choice.filePaths[0];if(!file||f.statSync(file).size>64*1024)throw Error('Файл виджета слишком большой.');dashboardStore.import(JSON.parse(f.readFileSync(file,'utf8').replace(/^\uFEFF/,'')));break;}
          case 'dashboardAddApp':{exact([]);const choice=await dialog.showOpenDialog(window,{title:'Добавить приложение',properties:['openFile'],filters:[{name:'Приложения и ярлыки',extensions:['exe','lnk']}]});if(choice.canceled)break;const file=validateAppPath(choice.filePaths[0]);if(!f.statSync(file).isFile())throw Error('Не найдено приложение.');let icon='';try{icon=(await app.getFileIcon(file,{size:'large'})).toDataURL();}catch{}dashboardStore.addApp(file,path.basename(file,path.extname(file)).slice(0,64),icon);break;}
          case 'dashboardLaunchApp':{exact(['id']);const a=dashboardStore.app(payload.id);if(!a||!f.existsSync(a.file))throw Error('Приложение недоступно.');await launchOrFocus(a.file,{launch:async()=>{const error=await shell.openPath(a.file);if(error)throw Error('Не удалось открыть приложение.');},hide:hideForApplication});break;}
          case 'dashboardOpenContact':{exact(['id','mode']);if(typeof payload.id!=='string'||payload.id.length>128||!['chat','video'].includes(payload.mode))throw Error('Некорректный контакт.');const data=dashboardStore.public(),w=data.layout.find(x=>x.id===payload.id),m=w&&data.catalog.find(x=>x.id===w.widget);if(!w||m?.kind!=='telemost-contact')throw Error('Контакт недоступен.');if(payload.mode==='video')contactVideoAvailable=contactCallAvailable();const links=contactLinks(w.config,contactVideoAvailable);const result=await openContactAndFocus(links,payload.mode,{open:url=>shell.openExternal(url)});if(payload.mode==='chat')log({component:'telemost',event:'contact-focus',focused:result.focused});break;}
          case 'dashboardRenameApp':exact(['id','label']);dashboardStore.renameApp(payload.id,payload.label);break;
          case 'dashboardRemoveApp':exact(['id']);dashboardStore.removeApp(payload.id);break;
          case 'calendarConnect':exact(['username','password']);diagnostics?.protect(payload.password);await calendarService.connect(payload.username,payload.password);lastCalendarCheck=Date.now();break;
          case 'calendarConnectIcal':{exact(['url']);if(typeof payload.url==='string'&&payload.url.length<=4096){diagnostics?.protect(payload.url);try{diagnostics?.protect(new URL(payload.url).searchParams.get('private_token'));}catch{}}await calendarService.connectIcal(payload.url);lastCalendarCheck=Date.now();meetingQueue=[];clearMeetingAlert();break;}
          case 'calendarRefresh':exact([]);await calendarService.refresh();lastCalendarCheck=Date.now();break;
          case 'calendarMinutes':exact(['minutes']);calendarService.setMinutes(payload.minutes);break;
          case 'calendarForget':exact([]);calendarService.forget();meetingQueue=[];clearMeetingAlert();break;
          case 'calendarUrgent':exact(['enabled']);calendarService.setUrgent(payload.enabled);if(!payload.enabled){meetingQueue=[];clearMeetingAlert();}break;
          case 'calendarDismiss':exact([]);clearMeetingAlert();break;
          case 'calendarOpenEvent':{exact(['id']);const row=calendarService.events.find(e=>e.id===payload.id);if(!row)throw Error('Событие недоступно.');const link=calendarService.eventLinkFor(payload.id);if(!link)throw Error('В экспорте нет адреса события.');await shell.openExternal(link);if(meetingAlert?.id===payload.id)clearMeetingAlert();break;}
          case 'calendarJoin':{exact(['id']);const link=calendarService.linkFor(payload.id);if(!link)throw Error('Ссылка на встречу не найдена или не поддерживается.');await shell.openExternal(link);if(meetingAlert?.id===payload.id)clearMeetingAlert();break;}
          case 'calendarHelp':exact([]);await shell.openExternal('https://yandex.ru/support/id/ru/authorization/app-passwords.html');break;
          case 'calendarIcalHelp':exact([]);await shell.openExternal('https://yandex.ru/support/yandex-360/customers/calendar/web/ru/data-exchange/export');break;
          case 'calendarOpen':exact([]);await shell.openExternal('https://calendar.yandex.ru/');break;
        }break;
      }
      case 'launchTelemost': {
        if(event.sender!==window?.webContents||Object.keys(payload||{}).length)return {ok:false,error:'Недоступно'};
        const target=findTelemost();if(!target)throw Error('Яндекс Телемост не установлен.');await launchOrFocus(target,{launch:launchTelemost,hide:hideForApplication});break;
      }
      case 'saveTiles': {
        const keys = ['codex','vscode','pac','vpn','room','telemost','audio',...(dashboardStore?.public().apps||[]).map(x=>x.id)];
        if (event.sender !== window?.webContents || !Array.isArray(payload.order) || payload.order.length !== keys.length ||
            !keys.every(k=>payload.order.includes(k)) || !Array.isArray(payload.hidden) || payload.hidden.length>=keys.length ||
            payload.hidden.some(k=>!keys.includes(k)) || new Set(payload.hidden).size!==payload.hidden.length)
          return {ok:false,error:'Проверьте список плиток.'};
        store.save({tileOrder:payload.order.join(','),hiddenTiles:payload.hidden.join(',')});
        break;
      }
      case 'saveSettings': {
        const patch = {};
        for (const key of ['autoConnect', 'launchAtLogin', 'openCiscoWindow']) if (typeof payload[key] === 'boolean') patch[key] = payload[key];
        if (['light', 'dark'].includes(payload.theme)) patch.theme = payload.theme;
        if (patch.autoConnect && !usesLocal() && !store.hasPassword()) throw new Error('Сначала подключись с включённым сохранением пароля.');
        if ('launchAtLogin' in patch) {
          if (process.platform !== 'win32') throw new Error('Автозапуск доступен в Windows-сборке.');
          app.setLoginItemSettings({ openAtLogin: patch.launchAtLogin, path: process.execPath, args: ['--background'] });
        }
        store.save(patch); break;
      }
      case 'forgetPassword': store.forget(); sessionPassword = ''; break;
      case 'openTask': {
        if (typeof payload.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(payload.id) ||
            !state.tasks.items.some(task => task.id === payload.id)) return { ok: false, error: 'Задача больше не отображается в панели.' };
        if (state.connection !== 'connected') return { ok: false, error: 'Сначала подключите и откройте Codex.' };
        try { await shell.openExternal('codex://threads/' + encodeURIComponent(payload.id));  }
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
    if(name.startsWith('dashboard')||name.startsWith('calendar')||name.startsWith('launcherEdit')){broadcast();return {ok:false,error:error.message||'Действие не выполнено.'};}
    if(['roomRefresh','roomApply','roomSave','roomSaveMonitors','roomQuickAudio','roomQuickMute','roomQuickAudioProfile'].includes(name)){broadcast();return {ok:false,error:error.message||'Ошибка профиля комнаты.'};}
    if (name==='saveTiles') return {ok:false,error:'Не удалось сохранить расположение плиток.'};
    if (['openCiscoClient','saveCisco', 'forgetCisco', 'connectCisco', 'disconnectCisco', 'refreshCisco', 'cancelCisco'].includes(name)) {
      log({ component: 'cisco', event: 'action-failed', code: error.code });
      return { ok: false, error: error.message || 'Действие Cisco не выполнено.' };
    }
    if (['saveBrowserRoutes','openPersonalBrowser','refreshSystemPac','enableSystemPac','disableSystemPac'].includes(name)) {
      if(typeof log==='function')log({component:'system-pac',event:'action-failed',action:name,code:error.code});
      if (name === 'enableSystemPac' || name === 'saveBrowserRoutes') broadcast();
      return {ok:false,error:error.message||'Не удалось настроить личный браузер.'};
    }
    if (name === 'probeServer' || name === 'configureServer') {
      log({ component: 'server', event: 'wizard-failed', code: error.code });
      return { ok: false, error: error.message || 'Настройка сервера не выполнена.' };
    }
    showError(error); return { ok: false, error: state.error };
  }
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', showWindow);
  app.whenReady().then(() => {
    diagnostics = new Diagnostics(path.join(app.getPath('userData'), 'logs'));
    log({ component: 'app', event: 'start', version: app.getVersion(), platform: process.platform, arch: process.arch, osRelease: os.release(), electron: process.versions?.electron, node: process.versions?.node });
    store = new SettingsStore(app.getPath('userData'), safeStorage);
    if(process.argv.includes('--use-awg')&&awg.configured)store.save({connectionMode:'awg'});
    dashboardInit();
    systemPac=new SystemPac(app.getPath('userData'), {remember:true,ciscoStatus: () => state.cisco.status});try{if(systemPac.recover())log({component:'system-pac',event:'recovered'});}catch(error){state.pacNotice='Не удалось восстановить исходный PAC. Проверь настройки Windows.';log({component:'system-pac',event:'recovery-failed',message:error.message});}
    ciscoStore = new CiscoStore(app.getPath('userData'), safeStorage);
    roomService=new RoomService({store:new RoomStore(app.getPath('userData'))});
    if (process.platform === 'win32' && store.public().launchAtLogin) {
      app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: ['--background'] });
    }
    if (ciscoStore.loadError) state.cisco = { status: 'error', statusText: 'Проверь настройки Cisco', error: ciscoStore.loadError };
    applyServer();
    state.error = store.loadError || null;
    Menu.setApplicationMenu(null);
    window = createMainWindow();
    window.once('ready-to-show', () => { if (!process.argv.includes('--background')) showWindow(); });
    window.on('close', event => { if (!quitting) { event.preventDefault(); window.hide(); } });
    tray = new Tray(path.join(__dirname, '../assets/neutral.png'));
    tray.on('click', showWindow); tray.on('double-click', showWindow); updateTray();
    for (const event of ['display-metrics-changed', 'display-removed', 'display-added']) screen.on(event, () => {roomDisplayChanged();});
    taskCatalog = new TasksCatalog({ codexHome: process.env?.CODEX_HOME || path.join(os.homedir(), '.codex') });
    refreshTasks(); taskTimer = setInterval(refreshTasks, 2000);
    powerMonitor.on('resume', () => { if (state.connection === 'connected') refreshUsage(); refreshCisco(); refreshLocalProxyHealth(); });
    ipcMain.handle('companion:get-state', event => { authorize(event); return snapshot(event.sender); });
    ipcMain.handle('companion:action', handleAction);
    refreshCisco(); ciscoTimer = setInterval(refreshCisco, 30000);
    if (process.platform === 'win32' && !globalShortcut.register('Super+Alt+V', toggleCisco)) {
      ciscoShortcutError = 'Не удалось зарегистрировать Win+Alt+V: сочетание занято другой программой.';
      log({ component: 'cisco', event: 'shortcut-registration-failed' }); broadcast();
    } else log({ component: 'cisco', event: 'shortcut-registered' });
    if (process.argv.includes('--restore-proxy') && canConnect()) connectAndLaunch({ remember: true }, true).then(result=>{if(process.argv.includes('--rollback-on-failure')&&!result?.ok)app.quit();}).catch(error=>{showError(error);if(process.argv.includes('--rollback-on-failure'))app.quit();});
    else if (store.public().autoConnect && canConnect()) { if(usesLocal()&&!usesAwg()) autoLaunchPending=true; else connectAndLaunch({ remember: true }).catch(showError); }
    refreshLocalProxyHealth(); proxyHealthTimer=setInterval(refreshLocalProxyHealth,5000);
    void refreshRooms(false,true);roomTimer=setInterval(()=>void refreshRooms(true,false),15000);
    metricsTimer=setInterval(()=>{dashboardMetrics.sample();broadcast();},5000);void calendarTick();calendarTimer=setInterval(calendarTick,10000);
  }).catch(error => { log({ component: 'app', event: 'startup-failed', message: error.message }); dialog.showErrorBox('Codex Companion', 'Не удалось запустить приложение. Распакуй весь архив в отдельную папку и повтори.'); app.quit(); });
}
app.on('window-all-closed', () => {});
app.on('will-quit', () => globalShortcut?.unregisterAll());
app.on('before-quit', () => { log({ component: 'app', event: 'quit' }); quitting = true; ++operation; operationAbort?.abort(); cancelCisco(); probeAbort?.abort(); pendingServer = null; usageAbort?.abort(); clearTimeout(retryTimer); clearTimeout(usageTimer); clearInterval(taskTimer); clearInterval(ciscoTimer); clearInterval(proxyHealthTimer);clearInterval(roomTimer);clearTimeout(roomDebounce);clearInterval(metricsTimer);clearInterval(calendarTimer); try{systemPac?.disable();}catch(error){log({component:'system-pac',event:'restore-failed',message:error.message});} tunnel.stop(); localProxy.stop(); awg.stop(); sessionPassword = ''; });
