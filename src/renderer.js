'use strict';

(() => {
  const api = window.companion;
  const byId = id => document.getElementById(id);
  const connectionLabels = { disconnected: 'Не подключён', connecting: 'Подключаемся', connected: 'Подключён', reconnecting: 'Восстанавливаем', error: 'Ошибка соединения' };
  let state = null;
  let localBusy = false;
  let settingBusy = false;
  let localError = '';
  let editingPassword = false;
  let selectedBucket = '';
  let lastRefreshRequest = 0;
  let lastLiveStatus = '';
  let diagnosticBusy = false;
  let diagnosticStatus = '';
  let diagnosticFailed = false;
  let wizardBusy = '';
  let wizardStatus = '';
  let wizardFailed = false;
  let wizardChallenge = null;
  let wizardDraftDirty = false;
  let wizardDraftVersion = 0;
  let wizardPopulated = false;
  let ciscoActionBusy = '';
  let ciscoActionSequence = 0;
  let ciscoDraftDirty = false;
  let ciscoPopulated = false;
  let ciscoLocalError = '';
  let ciscoFormStatus = '';
  let ciscoFormFailed = false;
  let themeBusy = false;

  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const clamp = value => Math.max(0, Math.min(100, value));
  const formatNumber = value => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(value);

  function periodLabel(minutes, fallback) {
    if (!finite(minutes) || minutes <= 0) return fallback;
    if (minutes === 10080) return 'Неделя';
    if (minutes === 1440) return '24 часа';
    if (minutes % 1440 === 0) return `${formatNumber(minutes / 1440)} дн.`;
    if (minutes % 60 === 0) return `${formatNumber(minutes / 60)} ч`;
    return `${formatNumber(minutes)} мин`;
  }

  function resetLabel(seconds) {
    if (!finite(seconds) || seconds <= 0) return 'Время обновления не указано';
    const reset = new Date(seconds * 1000);
    if (!Number.isFinite(reset.getTime())) return 'Время обновления не указано';
    const now = new Date();
    if (reset <= now) return 'Период закончился · обновите';
    const today = reset.toDateString() === now.toDateString();
    const tomorrowDate = new Date(now);
    tomorrowDate.setDate(now.getDate() + 1);
    const tomorrow = reset.toDateString() === tomorrowDate.toDateString();
    const date = today ? 'сегодня' : tomorrow ? 'завтра' : reset.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
    return `Обновится ${date}, ${reset.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
  }

  function setError(message) {
    localError = typeof message === 'string' ? message : String(message || 'Не удалось выполнить действие.');
    renderError();
  }

  function renderError() {
    const message = localError || (state && state.error) || '';
    byId('error-panel').hidden = !message;
    byId('error-text').textContent = message;
    updateFeedback();
  }

  function renderDiagnostics() {
    for (const id of ['error-open-logs', 'error-copy-diagnostics', 'settings-open-logs', 'settings-copy-diagnostics']) {
      byId(id).disabled = diagnosticBusy;
    }
    for (const id of ['error-diagnostic-status', 'settings-diagnostic-status']) {
      const status = byId(id);
      status.hidden = !diagnosticStatus;
      status.textContent = diagnosticStatus;
      status.classList.toggle('failed', diagnosticFailed);
    }
  }

  async function diagnosticAction(name) {
    if (diagnosticBusy) return;
    diagnosticBusy = true;
    diagnosticFailed = false;
    diagnosticStatus = name === 'copyDiagnostics' ? 'Готовим диагностику…' : 'Открываем журнал…';
    renderDiagnostics();
    try {
      await action(name);
      diagnosticStatus = name === 'copyDiagnostics' ? 'Диагностика скопирована.' : 'Папка с журналом открыта.';
    } catch (error) {
      diagnosticFailed = true;
      diagnosticStatus = error.message || 'Не удалось открыть диагностику. Повторите попытку.';
    } finally {
      diagnosticBusy = false;
      renderDiagnostics();
    }
  }

  function renderCisco() {
    const cisco = state?.cisco || {};
    const status = cisco.status || 'idle';
    const labels = { idle: 'Не настроен', checking: 'Проверяем', connecting: 'Подключаемся', connected: 'Подключён', disconnected: 'Не подключён', disconnecting: 'Отключаемся', error: 'Ошибка', unsupported: 'Недоступен' };
    const globalBusy = localBusy || wizardBusy || state?.launching || ['connecting', 'reconnecting'].includes(state?.connection);
    const busy = Boolean(ciscoActionBusy || cisco.busy || globalBusy);
    const canCancel = ['connecting', 'disconnecting'].includes(status);
    byId('cisco-status').className = `status-chip ${status}`;
    byId('cisco-status-label').textContent = labels[status] || 'Неизвестно';
    byId('cisco-connect').title = cisco.configured ? 'Подключить Cisco' : 'Открыть настройки Cisco QuickLogin';
    byId('cisco-connect').hidden = status === 'connected' || canCancel;
    byId('cisco-connect').disabled = busy || status === 'unsupported';
    byId('cisco-disconnect').hidden = status !== 'connected' && !canCancel;
    byId('cisco-disconnect').textContent = canCancel ? 'Отменить' : 'Отключить';
    byId('cisco-disconnect').disabled = ciscoActionBusy === 'cancelCisco' || (!canCancel && busy);
    byId('cisco-refresh').disabled = busy || status === 'unsupported';
    byId('cisco-refresh').classList.toggle('busy', status === 'checking' || ciscoActionBusy === 'refreshCisco');
    byId('cisco-status-text').textContent = cisco.statusText || '';
    byId('cisco-status-text').hidden = !cisco.statusText || !['checking', 'connecting', 'disconnecting', 'unsupported'].includes(status);
    byId('open-cisco').disabled=busy||status==='unsupported';
    if(status==='connected'&&!ciscoActionBusy&& !cisco.error) ciscoLocalError='';
    const error = ciscoLocalError || cisco.error || '';
    byId('cisco-error').textContent = error;
    byId('cisco-error').hidden = !error;
    byId('cisco-saved-label').textContent = cisco.configured ? cisco.username || 'Настроен' : 'Не настроен';
    if (!ciscoPopulated || !ciscoDraftDirty) {
      for (const [id, key] of [['cisco-server', 'server'], ['cisco-username', 'username'], ['cisco-group', 'group'], ['cisco-cli-path', 'cliPath']]) byId(id).value = cisco[key] || '';
      byId('cisco-before-codex').checked = Boolean(cisco.connectBeforeCodex);
      ciscoPopulated = true;
    }
    const sameIdentity = byId('cisco-server').value.trim() === (cisco.server || '') && byId('cisco-username').value.trim() === (cisco.username || '');
    byId('cisco-password').placeholder = cisco.hasPassword && sameIdentity ? 'Сохранён · оставьте пустым' : 'Пароль Cisco';
    byId('cisco-totp').placeholder = cisco.hasTotp && sameIdentity ? 'Сохранён · оставьте пустым' : 'Base32 или otpauth://';
    for (const id of ['cisco-server', 'cisco-username', 'cisco-password', 'cisco-totp', 'cisco-group', 'cisco-cli-path', 'cisco-before-codex', 'cisco-save', 'cisco-forget']) byId(id).disabled = busy;
    byId('cisco-forget').hidden = !cisco.configured && !cisco.hasPassword && !cisco.hasTotp;
    byId('cisco-save').textContent = ciscoActionBusy === 'saveCisco' ? 'Сохраняем…' : 'Сохранить';
    byId('cisco-form-status').textContent = ciscoFormStatus;
    byId('cisco-form-status').hidden = !ciscoFormStatus;
    byId('cisco-form-status').classList.toggle('failed', ciscoFormFailed);
  }

  async function runCisco(name, payload) {
    if (ciscoActionBusy && name !== 'cancelCisco') return false;
    const currentAction = name;
    const sequence = ++ciscoActionSequence;
    ciscoActionBusy = currentAction;
    ciscoLocalError = '';
    ciscoFormFailed = false;
    render();
    try {
      await action(name, payload);
      return sequence === ciscoActionSequence;
    } catch (error) {
      if (sequence !== ciscoActionSequence) return false;
      if (name === 'saveCisco' || name === 'forgetCisco') {
        ciscoFormFailed = true;
        ciscoFormStatus = error.message || 'Не удалось сохранить настройки Cisco.';
      } else ciscoLocalError = error.message || 'Не удалось выполнить действие Cisco.';
      return false;
    } finally {
      if (sequence === ciscoActionSequence) ciscoActionBusy = '';
      render();
    }
  }

  async function saveCisco(event) {
    event.preventDefault();
    if (ciscoActionBusy || state?.cisco?.busy) return;
    const server = byId('cisco-server').value.trim();
    const username = byId('cisco-username').value.trim();
    const password = byId('cisco-password').value;
    const totpInput = byId('cisco-totp').value.trim();
    const sameIdentity = server === state?.cisco?.server && username === state?.cisco?.username;
    ciscoFormStatus = '';
    ciscoFormFailed = false;
    if (!server || !username || (!password && !(sameIdentity && state?.cisco?.hasPassword)) || (!totpInput && !(sameIdentity && state?.cisco?.hasTotp))) {
      ciscoFormFailed = true;
      ciscoFormStatus = 'Для нового сервера или логина укажите пароль и ключ одноразовых кодов.';
      renderCisco();
      return;
    }
    ciscoDraftDirty = true;
    if (await runCisco('saveCisco', { server, username, password, totpInput, group: byId('cisco-group').value.trim(), cliPath: byId('cisco-cli-path').value.trim(), connectBeforeCodex: byId('cisco-before-codex').checked })) {
      byId('cisco-password').value = '';
      byId('cisco-totp').value = '';
      ciscoDraftDirty = false;
      ciscoFormStatus = 'Сохранено. Пароль и ключ защищены Windows.';
      render();
    }
  }

  function renderWizard() {
    const server = state?.settings?.server || { host: '203.0.113.10', port: 22, username: 'root', prepared: false };
    byId('current-server-address').textContent = `${server.host}${server.port && server.port !== 22 ? `:${server.port}` : ''}`;
    if (!wizardPopulated || !wizardDraftDirty) {
      byId('profile-host').value = server.host || '';
      byId('profile-port').value = String(server.port || 22);
      byId('profile-username').value = server.username || 'root';
      if (!wizardPopulated) byId('profile-remember').checked = state?.settings?.rememberPassword !== false;
      wizardPopulated = true;
    }
    const anotherOperation = localBusy || ciscoActionBusy || state?.cisco?.busy || state?.launching || ['connecting', 'reconnecting'].includes(state?.connection);
    const disabled = Boolean(wizardBusy || anotherOperation);
    for (const id of ['profile-host', 'profile-port', 'profile-username', 'profile-password', 'profile-reveal-password', 'profile-remember', 'probe-server-button', 'trust-server-button']) byId(id).disabled = disabled;
    byId('probe-server-button').hidden = Boolean(wizardChallenge);
    byId('probe-server-button').textContent = wizardBusy === 'probing' ? 'Проверяем сервер…' : 'Подготовить и подключить';
    byId('server-trust').hidden = !wizardChallenge;
    byId('cancel-server-trust').disabled = Boolean(wizardBusy);
    byId('trust-server-button').textContent = wizardBusy === 'preparing' ? 'Подготавливаем…' : 'Доверять и подготовить';
    byId('server-fingerprint').textContent = wizardChallenge?.fingerprint || '';
    const message = wizardBusy === 'preparing' && state?.statusText ? state.statusText : wizardStatus;
    byId('server-wizard-status').hidden = !message;
    byId('server-wizard-status').textContent = message;
    byId('server-wizard-status').classList.toggle('failed', wizardFailed);
    const fingerprint = typeof state?.serverFingerprint === 'string' ? state.serverFingerprint : '';
    byId('current-server-fingerprint').hidden = !fingerprint || Boolean(wizardChallenge);
    byId('current-server-fingerprint').textContent = fingerprint ? `Сохранённый ключ: ${fingerprint}` : '';
  }

  function readServerDraft() {
    const host = byId('profile-host').value.trim();
    const port = Number(byId('profile-port').value);
    const username = byId('profile-username').value.trim();
    if (!host || host.length > 255 || /\s|:\/\/|[@/?#]/.test(host)) throw new Error('Введите IP-адрес сервера.');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH-порт должен быть числом от 1 до 65535.');
    if (!username || username.length > 64 || /\s/.test(username)) throw new Error('Введите логин SSH.');
    if (!byId('profile-password').value) throw new Error('Введите пароль нового VPS.');
    return { host, port, username };
  }

  async function probeServer(event) {
    event.preventDefault();
    if (wizardBusy || localBusy || state?.launching || ['connecting', 'reconnecting'].includes(state?.connection)) return;
    wizardFailed = false;
    wizardChallenge = null;
    try {
      const draft = readServerDraft();
      const draftVersion = wizardDraftVersion;
      wizardDraftDirty = true;
      wizardBusy = 'probing';
      wizardStatus = 'Проверяем ключ сервера…';
      render();
      // Password is deliberately excluded from this unauthenticated host-key probe.
      const result = await action('probeServer', draft);
      if (draftVersion !== wizardDraftVersion) { wizardStatus = 'Адрес изменён. Проверьте сервер ещё раз.'; return; }
      if (typeof result?.challenge !== 'string' || !result.challenge || typeof result.fingerprint !== 'string' || !result.fingerprint) throw new Error('Сервер не вернул ключ для подтверждения.');
      wizardChallenge = { challenge: result.challenge, fingerprint: result.fingerprint, draftVersion };
      wizardStatus = '';
    } catch (error) {
      wizardFailed = true;
      wizardStatus = error.message || 'Не удалось проверить сервер.';
    } finally {
      wizardBusy = '';
      render();
    }
  }

  async function trustAndPrepareServer() {
    if (wizardBusy || localBusy || state?.launching || ['connecting', 'reconnecting'].includes(state?.connection) || !wizardChallenge || wizardChallenge.draftVersion !== wizardDraftVersion) return;
    const password = byId('profile-password').value;
    if (!password) { wizardFailed = true; wizardStatus = 'Введите пароль нового VPS.'; renderWizard(); byId('profile-password').focus(); return; }
    const remember = byId('profile-remember').checked;
    const challenge = wizardChallenge.challenge;
    wizardBusy = 'preparing';
    wizardStatus = 'Сохраняем выбранный сервер…';
    wizardFailed = false;
    render();
    try {
      // The separate trust click is the only path that accepts a new host key.
      await action('configureServer', { challenge });
      wizardChallenge = null;
      byId('server-password').value = '';
      editingPassword = false;
      await action('connect', { password, remember, prepareServer: true });
      byId('profile-password').value = '';
      byId('profile-password').type = 'password';
      byId('profile-reveal-password').textContent = 'Показать';
      byId('profile-reveal-password').setAttribute('aria-pressed', 'false');
      byId('profile-reveal-password').setAttribute('aria-label', 'Показать пароль VPS');
      wizardDraftDirty = false;
      wizardStatus = 'Сервер готов. Codex открыт.';
    } catch (error) {
      wizardChallenge = null;
      wizardFailed = true;
      wizardStatus = error.message || 'Не удалось подготовить сервер.';
    } finally {
      wizardBusy = '';
      render();
    }
  }

  function renderQuota(prefix, quota, fallback, hasAccountData = false) {
    const remaining = quota && finite(quota.remaining) ? clamp(quota.remaining) : null;
    const available = remaining !== null;
    const label = periodLabel(quota && quota.windowMinutes, fallback);
    byId(`${prefix}-label`).textContent = label;
    byId(`${prefix}-value`).textContent = available ? formatNumber(remaining) : '—';
    byId(`${prefix}-percent`).hidden = !available;
    byId(`${prefix}-caption`).textContent = available ? 'осталось' : hasAccountData ? 'Не предоставлен' : 'Нет данных';
    byId(`${prefix}-fill`).style.width = available ? `${remaining}%` : '0%';
    byId(`${prefix}-reset`).textContent = available ? resetLabel(quota.resetsAt) : '';
    const track = byId(`${prefix}-track`);
    track.setAttribute('aria-label', `Остаток лимита: ${label}`);
    if (available) track.setAttribute('aria-valuenow', String(remaining));
    else track.removeAttribute('aria-valuenow');
    track.setAttribute('aria-valuetext', available ? `${formatNumber(remaining)} процентов осталось` : 'Нет данных');
    const card = byId(`quota-${prefix}`);
    card.classList.toggle('empty', !available);
    card.classList.toggle('low', available && remaining > 15 && remaining <= 30);
    card.classList.toggle('exhausted', available && remaining <= 15);
  }

  function renderUsage() {
    const usage = state?.usage || { status: 'empty', data: null };
    const buckets = Array.isArray(usage.data?.buckets) ? usage.data.buckets : [];
    if (!buckets.some(bucket => bucket.id === selectedBucket)) selectedBucket = buckets.find(bucket => bucket.id === 'codex')?.id || buckets[0]?.id || '';
    const select = byId('bucket-select');
    const optionSignature = buckets.map(bucket => `${bucket.id}\u0000${bucket.name}`).join('\u0001');
    if (select.dataset.signature !== optionSignature) {
      select.replaceChildren(...buckets.map(bucket => {
        const option = document.createElement('option');
        option.value = bucket.id;
        option.textContent = bucket.name || bucket.id || 'Codex';
        return option;
      }));
      select.dataset.signature = optionSignature;
    }
    select.value = selectedBucket;
    byId('bucket-row').hidden = buckets.length < 2;
    const bucket = buckets.find(item => item.id === selectedBucket) || buckets[0];
    renderQuota('primary', bucket?.primary, 'Текущий период', Boolean(bucket));
    const hasSecondary = finite(bucket?.secondary?.remaining);
    renderQuota('secondary', bucket?.secondary, 'Период', Boolean(bucket));
    byId('quota-secondary').hidden = !hasSecondary;
    byId('quota-grid').classList.toggle('single', !hasSecondary);
    byId('quota-grid').classList.toggle('stale', Boolean(usage.data) && ['stale', 'error'].includes(usage.status));

    const fetched = usage.data?.fetchedAt ? new Date(usage.data.fetchedAt) : null;
    const hasTime = fetched && Number.isFinite(fetched.getTime());
    const time = hasTime ? fetched.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
    let message = 'Нет данных';
    if (usage.status === 'loading') message = 'Обновление…';
    else if (usage.status === 'cached') message = 'Сбой обновления. Данные на '+time;
    else if (usage.status === 'ready' && bucket) message = time ? `Обновлено в ${time}` : 'Обновлено';
    else if (usage.status === 'ready') message = 'Лимит не предоставлен';
    else if (usage.status === 'stale') message = `Прошлые данные${time ? ` · ${time}` : ''}`;
    else if (usage.status === 'error') message = usage.error || 'Не удалось получить лимиты. Проверьте вход в Codex.';
    byId('usage-status').textContent = message;
    byId('usage-status').title = usage.error || '';
    byId('freshness-dot').className = `freshness-dot ${usage.status}`;
    byId('usage-status').parentElement.className = `usage-footer ${usage.status}`;
    byId('refresh-button').disabled = usage.status === 'loading' || state?.connection !== 'connected';
    byId('refresh-button').classList.toggle('busy', usage.status === 'loading');
    updateMini(bucket);
  }

  let transportDirty = false;
  let browserDirty=false, browserPopulated=false, browserBusy=false;
  let pacMismatch = false;
  function browserDraft() {
    return {groups:[...byId('browser-group-list').querySelectorAll('input:checked')].map(x=>x.value),custom:byId('browser-custom').value.split(/[\n,;]+/).map(x=>x.trim()).filter(Boolean)};
  }
  function renderBrowserRoutes(localMode) {
    const status=state.localProxyHealth?.status||'checking';
    byId('proxy-health').className='proxy-health '+(transportDirty?'checking':status);
    byId('proxy-health-label').textContent=transportDirty?'Сохрани параметры, чтобы проверить':status==='available'?'Локальный прокси доступен':status==='unavailable'?'Локальный прокси отключён / порт не отвечает': 'Проверяем локальный прокси…';
    byId('proxy-health').title='Проверка локального порта. Доступ к интернету проверяется при подключении Codex.';
    if(!browserPopulated && Array.isArray(state.browserGroups)){
      for(const group of state.browserGroups){
        const label=document.createElement('label');label.className='browser-check';
        const input=document.createElement('input');input.type='checkbox';input.value=group.id;
        input.addEventListener('change',()=>{browserDirty=true;render();});
        const span=document.createElement('span');span.textContent=group.label;label.title=(group.domains||[]).join(', ');
        label.append(input,span);byId('browser-group-list').append(label);
      }
      browserPopulated=true;
    }
    if(!browserDirty){
      const routes=state.settings?.browserRoutes||{groups:[],custom:[]};
      for(const box of byId('browser-group-list').querySelectorAll('input'))box.checked=routes.groups.includes(box.value);
      if(document.activeElement!==byId('browser-custom'))byId('browser-custom').value=routes.custom.join('\n');
    }
    const draft = browserDraft();
    const count = draft.groups.length + draft.custom.length;
    byId('browser-selected-count').textContent=count+' выбрано'+(browserDirty?' · не сохранено':'');
    const locked = browserBusy || Boolean(state.pacUpdating);
    byId('browser-save').disabled=locked||!browserDirty;
    const active = Boolean(state.systemPacActive);
    const mode = byId('browser-mode');
    mode.textContent = state.pacUpdating ? 'Применяем корпоративные правила…'
      : state.pacNotice || (active && state.systemPacOffline && !pacMismatch
        ? 'Без Cisco через прокси идут только выбранные сайты. Остальные открываются напрямую.' : '');
    mode.hidden = !mode.textContent;
    if (state.pacUpdating) byId('browser-result').hidden = true;
    const requirement = transportDirty ? 'Сохрани настройки Proxy GPT.'
      : !localMode || state.settings.localProxy?.protocol !== 'http' ? 'Выбери локальный HTTP-прокси в настройках Proxy GPT.'
      : status === 'unavailable' && state.settings.connectionMode!=='awg' ? 'Локальный прокси не отвечает.'
      : status !== 'available' && state.settings.connectionMode!=='awg' ? 'Проверяем локальный прокси…' : '';
    byId('browser-requirement').hidden = !requirement;
    byId('browser-requirement').textContent = requirement;
    byId('browser-chrome').hidden = active;
    byId('browser-chrome').disabled = locked || Boolean(requirement);
    byId('browser-yandex').hidden = !active;
    byId('browser-yandex').disabled = locked;
    byId('browser-refresh').disabled = locked;
    if (!active) pacMismatch = false;
    byId('browser-status').classList.toggle('connected', active && !pacMismatch);
    byId('system-pac-status').textContent = pacMismatch ? 'PAC изменён' : active ? 'Подключён' : 'Не подключён';
    for (const input of byId('browser-group-list').querySelectorAll('input')) input.disabled = locked;
    byId('browser-custom').disabled = locked;
    updateSiteCheck();
  }

  let siteBusy=false, siteSignature='';
  function updateSiteCheck() {
    const settings=state.settings;
    const can=['local','awg'].includes(settings.connectionMode)&&settings.localProxy?.protocol==='http';
    const list=state.checkableSites||[];
    const signature=JSON.stringify([list,settings.localProxy,settings.connectionMode,state.systemPacActive,state.systemPacOffline]);
    const select=byId('site-choice');
    if(signature!==siteSignature) {
      const old=select.value;
      const main=['chatgpt.com','www.youtube.com','rutracker.org'].filter(k=>list.includes(k));
      const opts=main.length>1?[new Option(main.length===3?'ChatGPT, YouTube и RuTracker':'Основные сайты','main')]:[];
      select.replaceChildren(...opts,new Option('Все сохранённые сайты ('+list.length+')','saved'),...list.map(h=>new Option(h,h)));
      if(old&&Array.from(select.options).some(o=>o.value===old))select.value=old;
      byId('site-results').replaceChildren();
      siteSignature=signature;
    }
    const disabled=siteBusy||browserDirty||browserBusy||state.pacUpdating||!can||!list.length;
    byId('site-check').disabled=select.disabled=!!disabled;
    byId('site-check').textContent=siteBusy?'Проверяю…':'Проверить';
    byId('site-caption').textContent=!can?'Выбери локальный HTTP-прокси.':browserDirty?'Сохрани изменения перед проверкой.':!list.length?'Выбери сайты и сохрани список.':'Маршрут приложения и отдельный запрос HTTPS через порт '+settings.localProxy.port+'.';
  }
  byId('site-choice').onchange=()=>byId('site-results').replaceChildren();
  byId('site-check').onclick=async()=>{
    if(siteBusy)return;
    const sig=siteSignature, result=byId('site-results');
    const show=(tag,txt,cls='',parent=result)=>{
      const el=document.createElement(tag);el.textContent=txt;el.className=cls;parent.append(el);return el;
    };
    siteBusy=true;updateSiteCheck();result.replaceChildren();
    try {
      const {rows,applied}=await action('checkSites',{choice:byId('site-choice').value});
      if(sig!==siteSignature){show('p','Настройки изменились. Повтори проверку.');return;}
      show('p',(applied?'PAC Компаньона применён':'PAC Компаньона не активен')+' · '+new Date().toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}),'site-summary');
      const hints={proxy:'Порт недоступен',tls:'Сбой TLS',http:'Нет ответа',certificate:'Ошибка сертификата',refused:'Отказ прокси'};
      const paths={local:'Прокси',direct:'Напрямую',other:'Другой',unknown:'Неизвестно'};
      const header=show('div','','site-row site-head');
      for(const label of ['Сайт','Маршрут','Через прокси'])show('span',label,'',header);
      for(const row of rows) {
        const tr=show('div','','site-row');
        show('span',row.host,'',tr).title=row.host;
        show('span',paths[row.route]||'—',row.route==='local'?'good':'warn',tr);
        const label=row.status==='response'?'HTTP '+row.code:hints[row.status]||'Тайм-аут';
        const cell=show('span',label,row.status==='response'&&row.code<400?'good':'warn',tr);
        cell.title=row.ms+' мс';
      }
      if(rows.some(row=>row.host==='rutracker.org'&&row.status!=='response'))show('p','В Amnezia Premium для трекеров нужна локация «Швейцария [P2P]». Текущая локация не менялась.','site-note');
    } catch(err) {show('p',err.message,'warn');}
    finally {siteBusy=false;updateSiteCheck();}
  };
  byId('open-cisco').onclick=()=>runCisco('openCiscoClient');

  async function browserAction(browser) {
    if (browserBusy || state.pacUpdating) return;
    browserBusy = true;
    const refresh = browser === 'refresh';
    byId('browser-refresh').classList.toggle('busy', refresh);
    render();
    const result = byId('browser-result');
    result.hidden = false;
    result.classList.remove('failed');
    result.textContent = refresh ? 'Проверяем состояние…' : 'Применяем…';
    try {
      // Even with unsaved edits, refresh and disconnect must not save routes.
      if (refresh) {
        const check = await action('refreshSystemPac');
        pacMismatch = check.active && !check.applied;
        if (pacMismatch) throw Error('В Windows выбран другой PAC. Настройки не изменены.');
        if (['local','awg'].includes(state.settings.connectionMode) && !check.reachable) throw Error('Локальный прокси не отвечает.');
        result.textContent = check.active ? 'Windows использует PAC Companion.' : 'Системный прокси Companion отключён.';
      } else if (browser === 'disable') {
        await action('disableSystemPac');
        result.textContent = pacMismatch ? 'Прокси Companion отключён. Внешний PAC сохранён.' : 'Исходный системный PAC восстановлен.';
      } else {
        if (browserDirty) {
          await action('saveBrowserRoutes', browserDraft());
          browserDirty = false;
          pacMismatch = false;
        }
        if (browser === 'enable') {
          await action('enableSystemPac');
          result.hidden = true;
        } else result.textContent = 'Список сохранён.';
      }
    } catch (e) {
      result.textContent = e.message || 'Не удалось выполнить действие.';
      result.classList.add('failed');
    } finally {
      try { state = await api.getState(); }
      catch (e) { result.textContent = e.message; result.classList.add('failed'); }
      browserBusy = false;
      byId('browser-refresh').classList.remove('busy');
      render();
    }
  }
  function render() {
    if (!state) return;
    const theme = state.settings?.theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    for (const value of ['light', 'dark']) {
      byId(`theme-${value}`).setAttribute('aria-pressed', String(theme === value));
      byId(`theme-${value}`).disabled = themeBusy;
    }
    const connection = state.connection || 'disconnected';
    const busy = localBusy || Boolean(wizardBusy) || Boolean(ciscoActionBusy) || state.cisco?.busy || state.launching || connection === 'connecting' || connection === 'reconnecting';
    byId('status-chip').className = `status-chip ${connection}`;
    byId('status-label').textContent = connectionLabels[connection] || 'Не подключён';
    byId('connection-description').textContent = state.statusText || '';
    byId('connection-description').hidden = !(state.launching || ['connecting','reconnecting'].includes(connection));
    byId('status-chip').title = state.statusText || '';
    const liveStatus = `${connectionLabels[connection] || ''}. ${state.statusText || ''}`;
    if (liveStatus !== lastLiveStatus) { byId('connection-live').textContent = liveStatus; lastLiveStatus = liveStatus; }
    const selectedMode = state.settings?.connectionMode || 'vps';
    if (!transportDirty) {
      byId('connection-mode').value = selectedMode;
      byId('local-proxy-protocol').value = state.settings?.externalLocalProxy?.protocol || state.settings?.localProxy?.protocol || 'http';
      byId('local-proxy-port').value = String(state.settings?.externalLocalProxy?.port || state.settings?.localProxy?.port || 10808);
    }
    const isLocalDraft = byId('connection-mode').value === 'local';
    const isAwgDraft = byId('connection-mode').value === 'awg';
    const localMode = ['local','awg'].includes(selectedMode);
    byId('awg-info').hidden=!isAwgDraft;
    byId('awg-info').textContent=state.awgConfigured ? (state.awgRunning?'Amnezia Premium запущен.':'Amnezia Premium готов. Запустится автоматически.'):'Конфигурация Amnezia Premium не установлена.';
    renderBrowserRoutes(localMode);
    const transportLocked = busy || browserBusy || state.pacUpdating || connection === 'connected';
    for (const id of ['connection-mode','local-proxy-protocol','local-proxy-port','save-transport']) byId(id).disabled = transportLocked;
    byId('local-proxy-fields').hidden = !isLocalDraft;
    byId('save-transport').hidden = !transportDirty;
    const needsPassword = !state.hasPassword || editingPassword;
    byId('password-section').hidden = isLocalDraft || isAwgDraft || !needsPassword;
    byId('saved-password').hidden = isLocalDraft || isAwgDraft || needsPassword;
    byId('server-wizard').hidden = isLocalDraft || isAwgDraft || localMode;
    byId('local-proxy-port').disabled = transportLocked || !isLocalDraft;
    byId('proxy-connect').disabled = busy || transportDirty;
    byId('server-password').disabled = busy;
    byId('remember-password').disabled = busy;
    byId('reveal-password').disabled = busy;
    byId('change-password').disabled = busy;
    byId('connect-button').disabled = busy || transportDirty;
    byId('vscode-button').disabled = busy || transportDirty;
    const launchingVSCode = state.launching && state.launchTarget === 'vscode';
    const launchingCodex = state.launching && !launchingVSCode;
    byId('connect-button').classList.toggle('busy', Boolean(launchingCodex));
    byId('vscode-button').classList.toggle('busy', Boolean(launchingVSCode));
    byId('connect-button-label').textContent = launchingCodex ? 'Открываем Codex…' : connection === 'reconnecting' ? 'Восстанавливаем…' : 'Перезапустить Codex';
    byId('vscode-button-label').textContent = launchingVSCode ? 'Открываем VS Code…' : 'Открыть VS Code';
    const connectionPending = connection === 'connecting' || connection === 'reconnecting' || state.launching;
    byId('disconnect-button').disabled = false;
    byId('disconnect-button').textContent = connectionPending ? 'Отменить' : 'Отключить';
    byId('proxy-connect').hidden = connection === 'connected' || Boolean(connectionPending);
    byId('disconnect-button').hidden = !byId('proxy-connect').hidden;
    byId('app-version').textContent = `v${state.version || '0.3.0'}`;
    const settings = state.settings || {};
    for (const [id, key] of [['auto-connect', 'autoConnect'], ['launch-at-login', 'launchAtLogin'], ['cisco-window','openCiscoWindow']]) {
      byId(id).checked = Boolean(settings[key]);
      byId(id).disabled = settingBusy;
    }
    for (const [id, key] of [['desktop-path', 'desktopPath'], ['cli-path', 'cliPath']]) {
      const path = settings[key] || 'Определяется автоматически';
      byId(id).textContent = path;
      byId(id).title = path;
    }
    byId('forget-password').hidden = isLocalDraft || !state.hasPassword;
    byId('forget-password').disabled = busy || settingBusy;
    byId('choose-desktop').disabled = busy || settingBusy;
    byId('choose-cli').disabled = busy || settingBusy;
    renderError();
    renderDiagnostics();
    renderCisco();
    renderWizard();
    renderUsage();
  }

  async function action(name, payload) {
    if (!api) throw new Error('Запустите Codex Companion как приложение.');
    const result = await api.action(name, payload);
    if (result && result.ok === false) throw new Error(result.error || 'Не удалось выполнить действие.');
    return result;
  }

  async function runAction(name, payload, options = {}) {
    if (options.busy && localBusy) return false;
    if (options.busy) localBusy = true;
    localError = '';
    render();
    try {
      await action(name, payload);
      return true;
    } catch (error) {
      setError(error.message);
      return false;
    } finally {
      if (options.busy) localBusy = false;
      render();
    }
  }

  byId('browser-custom').addEventListener('input',()=>{browserDirty=true;render();});
  byId('browser-refresh').addEventListener('click', () => browserAction('refresh'));
  byId('browser-save').addEventListener('click',()=>browserAction(null));
  byId('browser-chrome').addEventListener('click',()=>browserAction('enable'));
  byId('browser-yandex').addEventListener('click',()=>browserAction('disable'));
  for (const id of ['connection-mode','local-proxy-protocol','local-proxy-port']) {
    byId(id).addEventListener('input', () => { transportDirty = true; render(); });
  }
  byId('save-transport').addEventListener('click', async () => {
    const port=Number(byId('local-proxy-port').value);
    if(!Number.isInteger(port)||port<1||port>65535){setError('Некорректный порт прокси.');return;}
    const payload={connectionMode:byId('connection-mode').value,localProxy:{protocol:byId('local-proxy-protocol').value,port}};
    if(await runAction('saveTransport', payload, {busy:true})){transportDirty=false;render();}
  });
  byId('connect-form').addEventListener('invalid', () => { showPage('proxy'); }, true);
  byId('connect-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!state || localBusy || wizardBusy || ciscoActionBusy || state?.cisco?.busy || state?.launching || ['connecting', 'reconnecting'].includes(state?.connection)) return;
    if (transportDirty) { showPage('proxy'); return; }
    const localMode = ['local','awg'].includes(state?.settings?.connectionMode);
    const openVSCode = event.submitter?.id === 'vscode-button';
    if (openVSCode && state?.connection === 'connected') {
      await runAction('connectVSCode', {}, { busy: true });
      return;
    }
    const password = byId('server-password').value;
    if (!localMode && (!state?.hasPassword || editingPassword) && !password) {
      showPage('proxy');
      setError('Введите пароль вашего сервера.');
      byId('server-password').focus();
      return;
    }
    if (!openVSCode && state.tasks?.items?.length && !window.confirm('Есть незавершённые задачи Codex. При перезапуске они могут прерваться. Продолжить?')) return;
    const payload = { remember: byId('remember-password').checked };
    if (!localMode && state?.settings?.server?.prepared === false) payload.prepareServer = true;
    if (!localMode && password) payload.password = password;
    if (await runAction(openVSCode ? 'connectVSCode' : 'connect', payload, { busy: true })) {
      byId('server-password').value = '';
      byId('server-password').type = 'password';
      byId('reveal-password').textContent = 'Показать';
      byId('reveal-password').setAttribute('aria-pressed', 'false');
      byId('reveal-password').setAttribute('aria-label', 'Показать пароль');
      editingPassword = false;
      render();
    }
  });

  byId('cisco-form').addEventListener('submit', saveCisco);
  byId('cisco-connect').addEventListener('click', () => {
    if (!state?.cisco?.configured) {
      showPage('cisco');
      byId('cisco-server').focus();
    } else void runCisco('connectCisco');
  });
  byId('cisco-disconnect').addEventListener('click', () => void runCisco(['connecting', 'disconnecting'].includes(state?.cisco?.status) ? 'cancelCisco' : 'disconnectCisco'));
  byId('cisco-refresh').addEventListener('click', () => void runCisco('refreshCisco'));
  byId('cisco-forget').addEventListener('click', async () => {
    if (await runCisco('forgetCisco')) {
      byId('cisco-password').value = '';
      byId('cisco-totp').value = '';
      ciscoDraftDirty = false;
      ciscoFormStatus = 'Сохранённые данные Cisco удалены.';
      render();
    }
  });
  for (const id of ['cisco-server', 'cisco-username', 'cisco-password', 'cisco-totp', 'cisco-group', 'cisco-cli-path', 'cisco-before-codex']) {
    byId(id).addEventListener('input', () => { ciscoDraftDirty = true; ciscoFormStatus = ''; ciscoFormFailed = false; renderCisco(); });
  }
  for (const theme of ['light', 'dark']) byId(`theme-${theme}`).addEventListener('click', async () => {
    if (themeBusy) return;
    themeBusy = true;
    await runAction('saveSettings', { theme });
    themeBusy = false;
    render();
  });

  byId('reveal-password').addEventListener('click', () => {
    const reveal = byId('server-password').type === 'password';
    byId('server-password').type = reveal ? 'text' : 'password';
    byId('reveal-password').textContent = reveal ? 'Скрыть' : 'Показать';
    byId('reveal-password').setAttribute('aria-pressed', String(reveal));
    byId('reveal-password').setAttribute('aria-label', reveal ? 'Скрыть пароль' : 'Показать пароль');
  });

  byId('change-password').addEventListener('click', () => {
    editingPassword = true;
    render();
    byId('server-password').focus();
  });
  byId('disconnect-button').addEventListener('click', () => runAction('disconnect'));
  byId('hide-button').addEventListener('click', () => runAction('hide'));
  byId('choose-desktop').addEventListener('click', () => runAction('chooseDesktop'));
  byId('choose-cli').addEventListener('click', () => runAction('chooseCli'));
  byId('server-profile-form').addEventListener('submit', probeServer);
  byId('trust-server-button').addEventListener('click', trustAndPrepareServer);
  byId('cancel-server-trust').addEventListener('click', () => {
    if (wizardBusy) return;
    wizardChallenge = null;
    wizardStatus = '';
    wizardFailed = false;
    renderWizard();
  });
  for (const id of ['profile-host', 'profile-port', 'profile-username']) {
    byId(id).addEventListener('input', () => {
      wizardDraftDirty = true;
      wizardDraftVersion += 1;
      wizardChallenge = null;
      wizardStatus = '';
      wizardFailed = false;
      renderWizard();
    });
  }
  byId('profile-reveal-password').addEventListener('click', () => {
    const reveal = byId('profile-password').type === 'password';
    byId('profile-password').type = reveal ? 'text' : 'password';
    byId('profile-reveal-password').textContent = reveal ? 'Скрыть' : 'Показать';
    byId('profile-reveal-password').setAttribute('aria-pressed', String(reveal));
    byId('profile-reveal-password').setAttribute('aria-label', reveal ? 'Скрыть пароль VPS' : 'Показать пароль VPS');
  });
  for (const id of ['error-open-logs', 'settings-open-logs']) {
    byId(id).addEventListener('click', () => diagnosticAction('openLogs'));
  }
  for (const id of ['error-copy-diagnostics', 'settings-copy-diagnostics']) {
    byId(id).addEventListener('click', () => diagnosticAction('copyDiagnostics'));
  }
  byId('forget-password').addEventListener('click', async () => {
    if (await runAction('forgetPassword')) {
      byId('server-password').value = '';
      byId('remember-password').checked = state?.settings?.rememberPassword !== false;
      editingPassword = false;
      render();
    }
  });
  byId('bucket-select').addEventListener('change', event => {
    selectedBucket = event.target.value;
    renderUsage();
  });
  byId('refresh-button').addEventListener('click', async () => {
    if (Date.now() - lastRefreshRequest < 2000 || state?.usage?.status === 'loading' || state?.connection !== 'connected') return;
    lastRefreshRequest = Date.now();
    await runAction('refresh');
  });
  for (const [id, key] of [['auto-connect', 'autoConnect'], ['launch-at-login', 'launchAtLogin'], ['cisco-window','openCiscoWindow']]) {
    byId(id).addEventListener('change', async event => {
      const checked = event.target.checked;
      settingBusy = true;
      render();
      await runAction('saveSettings', { [key]: checked });
      settingBusy = false;
      render();
    });
  }

  // Compact view delegates every action to the same controls as the full settings forms.
  const $ = selector => document.querySelector(selector);
  const ui = $('.cc-ui');
  const btn = key => $('[data-do="'+key+'"]');
  const panels = {
    dashboard:['#dashboard-settings',null,'Каталог виджетов'],
    editor:['#editor',null,'VS Code'],
    room:['#room-panel',null,'Комната · мониторы и звук'],
    tiles:['#tiles',null,'Каталог приложений'],
    proxy:['.connection-panel','proxy-settings','Proxy GPT'],
    browser:['.browser-routes','browser-settings','Системный прокси'],
    cisco:['.cisco-panel','cisco-settings','Cisco VPN'],
    general:['#settings-panel','settings-panel','Общие настройки'],
    usage:['.usage-section',null,'Лимиты Codex']
  };
  let page='home', previous='home', lastHeight=0;
  const coreTileKeys=['codex','vscode','pac','vpn','room','telemost','audio'];let tileKeys=coreTileKeys.slice();
  const names={codex:'Proxy GPT',vscode:'VS Code',pac:'Системный прокси',vpn:'Cisco VPN',room:'Комната',telemost:'Телемост',audio:'Микрофон и звук'};
  const strip=$('.cc-apps'),folderPanel=byId('launcher-folder'),folderGrid=byId('folder-apps');
  const tiles=Object.fromEntries([...strip.children].map(el=>[el.dataset.key,el]));const folderTiles=Object.create(null);
  let order=tileKeys.slice(),hidden=[],folders=[],topOrder=[],tileSaving=false,drag=null,skipTile=null,signature='',editMode=false,openedFolder=null;
  const motion=()=>!matchMedia('(prefers-reduced-motion: reduce)').matches;
  const getTile=k=>tiles[k]||folderTiles[k];const groupFor=k=>folders.find(f=>f.members.includes(k));const folderFor=k=>folders.find(f=>f.id===k);
  const members=k=>folderFor(k)?.members||[k];
  let editBegin=null;
  function setEditMode(value){const was=editMode;editMode=!!value;strip.classList.toggle('launcher-editing',editMode);folderGrid.classList.toggle('launcher-editing',editMode);byId('launcher-done').hidden=!editMode;byId('launcher-cancel').hidden=!editMode;byId('dashboard-add-app').hidden=editMode;byId('folder-dissolve').hidden=!openedFolder;for(const t of [...Object.values(tiles),...Object.values(folderTiles)]){const b=t.querySelector('.tile-minus');if(b)b.hidden=!editMode;}if(editMode&&!was)editBegin=action('launcherEditBegin',{}).catch(e=>{setError(e.message);setEditMode(false);});}
  async function endEdit(cancel){if(!editMode||tileSaving||drag?.active)return;await editBegin;try{await action(cancel?'launcherEditCancel':'launcherEditCommit',{});state=await api.getState();setEditMode(false);closeFolder();signature='';render();}catch(e){setError(e.message);}}
  byId('launcher-done').onclick=e=>{e.stopPropagation();void endEdit(false);};byId('launcher-cancel').onclick=e=>{e.stopPropagation();void endEdit(true);};
  function closeFolder(){if(!openedFolder)return;for(const t of [...folderGrid.children]){t.hidden=true;strip.append(t);}openedFolder=null;folderPanel.hidden=true;byId('folder-dissolve').hidden=true;signature='';if(state)syncTiles();fit();}
  function openFolder(k){const f=folderFor(k);if(!f)return;if(openedFolder===k){closeFolder();return;}if(openedFolder)closeFolder();openedFolder=k;folderPanel.hidden=false;byId('folder-dissolve').hidden=false;byId('folder-name').value=f.label;renderFolder();fit();if(motion())folderPanel.animate([{opacity:0,transform:"translateY(-4px) scale(.98)"},{opacity:1,transform:"none"}],{duration:170,easing:"ease-out"});}
  byId('folder-close').onclick=e=>{e.stopPropagation();closeFolder();};
  byId('folder-name').onchange=e=>{if(openedFolder)void dashboardUI.perform('dashboardRenameFolder',{id:openedFolder,label:e.target.value.trim()});};
  byId('folder-dissolve').onclick=e=>{e.stopPropagation();if(openedFolder){const id=openedFolder;closeFolder();void dashboardUI.perform('dashboardDissolveFolder',{id});}};
  function renderFolder(){if(!openedFolder)return;const f=folderFor(openedFolder);if(!f){closeFolder();return;}if(document.activeElement!==byId('folder-name'))byId('folder-name').value=f.label;for(const k of f.members){const t=tiles[k];if(!t)continue;t.hidden=hidden.includes(k);folderGrid.append(t);}folderGrid.classList.toggle('launcher-editing',editMode);folderPanel.hidden=false;byId('folder-dissolve').hidden=false;}
  function topFor(fullOrder=order){const seen=new Set(),list=[];for(const k of fullOrder){if(hidden.includes(k))continue;const f=groupFor(k);const key=f?.id||k;if(!seen.has(key)){seen.add(key);list.push(key);}}return list;}
  function flatOrder(top){const desired=top.flatMap(k=>members(k).filter(x=>tileKeys.includes(x)));const set=new Set(desired),unique=[...new Set(desired)];let i=0;return order.map(k=>set.has(k)?unique[i++]:k);}
  function minusFor(key,tile){if(tile.querySelector('.tile-minus'))return;const b=document.createElement('button');b.type='button';b.className='tile-minus';b.hidden=!editMode;b.textContent='';const isFolder=key.startsWith('folder-');b.title=isFolder?'Разобрать папку':'Скрыть с главной';b.classList.toggle('folder-disassemble',isFolder);b.setAttribute('aria-label',isFolder?'Разобрать папку':'Убрать '+(names[key]||'плитку'));b.onclick=e=>{e.stopPropagation();if(!editMode)return;if(folderFor(key)){if(openedFolder===key)closeFolder();void dashboardUI.perform('dashboardDissolveFolder',{id:key});return;}if(openedFolder&&groupFor(key)?.id===openedFolder){void dashboardUI.perform('dashboardUngroupApp',{id:openedFolder,member:key});return;}const next=[...new Set([...hidden,...members(key)])];if(next.length>=tileKeys.length){setError('Оставь хотя бы одну плитку.');return;}void saveTiles(order,next);};tile.prepend(b);}
  function makeFolderTile(f){let tile=folderTiles[f.id];if(!tile){tile=document.createElement('div');tile.className='tile folder-tile';tile.dataset.key=f.id;const launch=document.createElement('button');launch.className='cc-app cc-folder';launch.dataset.folderId=f.id;const box=document.createElement('span');box.className='cc-icon-box folder-icon-box';const label=document.createElement('span');label.className='tile-label';launch.append(box,label);const count=document.createElement('button');count.className='editor-open folder-open-count';count.dataset.folderId=f.id;tile.append(launch,count);strip.append(tile);folderTiles[f.id]=tile;minusFor(f.id,tile);bindTileDrag(f.id,tile);}names[f.id]=f.label;tile.querySelector('.tile-label').textContent=f.label;const box=tile.querySelector('.folder-icon-box');box.replaceChildren();for(const k of f.members.filter(x=>!hidden.includes(x)).slice(0,4)){const img=tiles[k]?.querySelector('.cc-icon-box img, .cc-icon-box svg');if(img)box.append(img.cloneNode(true));}const count=tile.querySelector('.folder-open-count');count.textContent=f.members.filter(k=>!hidden.includes(k)).length+' прил.';for(const b of tile.querySelectorAll('[data-folder-id]')){b.title='Открыть папку '+f.label;b.setAttribute('aria-label',b.title);}return tile;}
  function makeCustomTile(a){let tile=tiles[a.id];if(!tile){tile=document.createElement('div');tile.className='tile custom-app-tile';tile.dataset.key=a.id;const launch=document.createElement('button');launch.className='cc-app';launch.dataset.do='launch-custom';launch.dataset.appId=a.id;const iconBox=document.createElement('span');iconBox.className='cc-icon-box';const icon=document.createElement('img');icon.alt='';icon.src=a.icon||'vendor/lucide/activity.svg';iconBox.append(icon);const label=document.createElement('span');label.className='tile-label';launch.append(iconBox,label);const open=document.createElement('button');open.className='editor-open';open.dataset.do='launch-custom';open.dataset.appId=a.id;open.innerHTML='<svg viewBox="0 0 24 24"><use href="#cc-forward"/></svg>';tile.append(launch,open);strip.append(tile);tiles[a.id]=tile;minusFor(a.id,tile);bindTileDrag(a.id,tile);signature='';}names[a.id]=a.label;tile.querySelector('.tile-label').textContent=a.label;for(const b of tile.querySelectorAll('[data-app-id]')){b.title='Открыть '+a.label;b.setAttribute('aria-label',b.title);}return tile;}
  function makeVisibilitySwitch(key){const b=document.createElement('button');b.type='button';b.className='app-visibility-switch';b.dataset.appVisibility=key;b.setAttribute('role','switch');const on=!hidden.includes(key);b.setAttribute('aria-checked',String(on));b.setAttribute('aria-label','Показывать '+names[key]);b.disabled=hidden.length===tileKeys.length-1&&on;b.title=on?'Скрыть с главной':'Показать на главной';b.onclick=e=>{e.stopPropagation();toggleTile(key,!on);};return b;}
  function catalogAppRow(key,settings=false){const row=document.createElement('div');row.className=settings?'tile-row app-catalog-row':'launcher-catalog-row app-catalog-row';const icon=tiles[key].querySelector('.cc-icon-box img,.cc-icon-box svg')?.cloneNode(true);if(icon)row.append(icon);const name=document.createElement('span');name.className='catalog-app-name';name.textContent=names[key];const f=groupFor(key);if(f)name.title='В папке '+f.label;row.append(name,makeVisibilitySwitch(key));if(settings&&!coreTileKeys.includes(key)){const edit=document.createElement('input');edit.className='custom-app-name';edit.value=names[key];edit.setAttribute('aria-label','Название '+names[key]);edit.maxLength=64;edit.onchange=()=>void dashboardUI.perform('dashboardRenameApp',{id:key,label:edit.value.trim()});name.replaceWith(edit);const del=document.createElement('button');del.className='small-button remove-custom-app';del.innerHTML='<svg viewBox="0 0 24 24"><use href="#cc-close"/></svg>';del.title='Убрать ярлык';del.setAttribute('aria-label','Убрать ярлык '+names[key]);del.onclick=()=>void dashboardUI.perform('dashboardRemoveApp',{id:key});row.append(del);}return row;}
  function renderLauncherCatalog(){const popup=byId('launcher-catalog-popup');if(popup.hidden)return;const list=byId('launcher-catalog-list');list.replaceChildren(...order.map(k=>catalogAppRow(k)));}
  function syncTiles(){if(drag?.active)return;const apps=state.dashboard?.apps||[],dynamic=apps.map(a=>a.id);folders=state.dashboard?.folders||[];for(const key of Object.keys(tiles)){if(!coreTileKeys.includes(key)&&!dynamic.includes(key)){tiles[key].remove();delete tiles[key];delete names[key];signature='';}}for(const key of Object.keys(folderTiles))if(!folderFor(key)){folderTiles[key].remove();delete folderTiles[key];delete names[key];signature='';}tileKeys=[...coreTileKeys,...dynamic];for(const a of apps)makeCustomTile(a);
    const saved=(state.settings.tileOrder||'').split(',');const valid=saved.filter((k,i)=>tileKeys.includes(k)&&saved.indexOf(k)===i);order=[...valid,...tileKeys.filter(k=>!valid.includes(k))];hidden=order.filter(k=>(state.settings.hiddenTiles||'').split(',').includes(k)||k==='audio'&&!saved.includes('audio'));if(hidden.length===tileKeys.length)hidden=[];topOrder=topFor();strip.dataset.count=String(topOrder.length);const maxColumns=state.dashboard?.appColumns||5;strip.dataset.columns=String(Math.max(1,Math.min(maxColumns,topOrder.length)));byId('launcher-columns').value=String(maxColumns);
    const sig=JSON.stringify([order,hidden,apps.map(a=>[a.id,a.label]),folders]);if(sig!==signature){for(const f of folders)makeFolderTile(f);for(const k of topOrder){const tile=getTile(k);if(!tile)continue;tile.hidden=false;tile.style.order="";strip.append(tile);}for(const k of tileKeys)if(!topOrder.includes(k)){tiles[k].hidden=true;tiles[k].style.order="";strip.append(tiles[k]);}for(const k of Object.keys(folderTiles))if(!topOrder.includes(k))folderTiles[k].hidden=true;signature=sig;renderFolder();const rows=byId('arrange');rows.replaceChildren(...order.map(key=>catalogAppRow(key,true)));renderLauncherCatalog();}

    byId('editor-visible').checked=!hidden.includes('vscode');byId('editor-visible').disabled=hidden.length===tileKeys.length-1&&!hidden.includes('vscode');byId('cisco-window').checked=!!state.settings.openCiscoWindow;byId('cisco-window').disabled=settingBusy;
  }
  async function saveTiles(nextOrder,nextHidden){if(tileSaving)return;tileSaving=true;byId('tiles').inert=byId('editor').inert=true;try{await action('saveTiles',{order:nextOrder,hidden:nextHidden});state=await api.getState();}catch(error){signature='';setError(error.message);}finally{tileSaving=false;byId('tiles').inert=byId('editor').inert=false;signature='';render();}}
  function moveTile(key,to){const next=order.filter(k=>k!==key);next.splice(to,0,key);if(next.join()!==order.join())void saveTiles(next,hidden);}
  function toggleTile(key,on){void saveTiles(order,on?hidden.filter(k=>k!==key):[...hidden,key]);}
  byId('launcher-columns').onchange=e=>void dashboardUI.perform('dashboardAppColumns',{columns:Number(e.target.value)});byId('reset-tiles').onclick=()=>saveTiles(tileKeys,[]);byId('editor-visible').onchange=e=>toggleTile('vscode',e.target.checked);byId('editor-launch').onclick=()=>activate('launch-editor');byId('editor-proxy').onclick=()=>showPage('proxy');
  function clearCandidate(){if(!drag)return;clearTimeout(drag.candidateTimer);clearTimeout(drag.reorderTimer);if(drag.candidate)getTile(drag.candidate)?.classList.remove('folder-candidate','folder-ready');drag.candidate=null;drag.armed=false;}
  function candidate(key){if(drag.candidate===key)return;clearCandidate();if(folderFor(drag.key))return;drag.candidate=key;getTile(key).classList.add('folder-candidate');drag.candidateTimer=setTimeout(()=>{if(drag?.active&&drag.candidate===key){drag.armed=true;getTile(key).classList.add('folder-ready');}},450);}
  // Static slots measured once. Animation never feeds the hit test.
  function slotRects(keys){return keys.map(k=>{const r=getTile(k).getBoundingClientRect();return {left:r.left,top:r.top,width:r.width,height:r.height,x:r.left+r.width/2,y:r.top+r.height/2};});}
  function nearestSlot(slots,x,y){let index=-1,best=Infinity;slots.forEach((r,i)=>{const d=Math.hypot(x-r.x,y-r.y);if(d<best){best=d;index=i;}});return index>=0?{index,rect:slots[index],distance:best}:null;}
  function anchorDraggedTile(d){if(!d?.active||!Number.isFinite(d.pointerX))return;const t=getTile(d.key);if(!t)return;t.style.transform='';const r=t.getBoundingClientRect();t.style.transform='translate('+(d.pointerX-d.ax-r.left)+'px,'+(d.pointerY-d.ay-r.top)+'px)';}
  function settleLauncher(d,drop,group){const before=new Map(d.keys.map(k=>[k,getTile(k)?.getBoundingClientRect()]));for(const [i,k] of (drop&&!group?d.keys:d.original).entries()){const t=getTile(k);if(!t)continue;t.getAnimations().forEach(a=>a.cancel());t.style.transform='';t.style.order=drop&&!group?String(i):'';}if(!motion()||group)return;for(const [k,r] of before){const t=getTile(k);if(!t||!r||t.hidden)continue;const n=t.getBoundingClientRect(),dx=r.left-n.left,dy=r.top-n.top;if(Math.abs(dx)+Math.abs(dy)>1)t.animate([{transform:'translate('+dx+'px,'+dy+'px)'},{transform:'none'}],{duration:220,easing:'cubic-bezier(.18,.75,.22,1)'});}}
  $('.cc-shell').addEventListener('scroll',()=>{if(drag?.active)anchorDraggedTile(drag);},{passive:true});window.addEventListener('resize',()=>{if(drag?.active)anchorDraggedTile(drag);});
  function previewMove(source,target,keys){const a=keys.indexOf(source),b=keys.indexOf(target);if(a<0||b<0||a===b)return;const before=new Map(keys.filter(k=>k!==source).map(k=>[k,getTile(k).getBoundingClientRect()]));keys.splice(b,0,keys.splice(a,1)[0]);keys.forEach((k,i)=>{const t=getTile(k);t.getAnimations().forEach(a=>a.cancel());t.style.order=String(i);});if(motion())for(const [k,r] of before){const t=getTile(k),n=t.getBoundingClientRect(),dx=r.left-n.left,dy=r.top-n.top;if(dx||dy)t.animate([{transform:'translate('+dx+'px,'+dy+'px)'},{transform:'none'}],{duration:135,easing:'ease-out'});}}
  function openLauncherCatalog(){const popup=byId('launcher-catalog-popup');popup.hidden=!popup.hidden;byId('room-quick-popup').hidden=true;byId('audio-quick-popup').hidden=true;renderLauncherCatalog();fit();}
  byId('launcher-catalog-close').onclick=e=>{e.stopPropagation();byId('launcher-catalog-popup').hidden=true;};byId('launcher-file-picker').onclick=e=>{e.stopPropagation();byId('launcher-catalog-popup').hidden=true;void dashboardUI.perform('dashboardAddApp');};
  function bindTileDrag(key,tile){const icon=tile.querySelector('.cc-app');if(!icon)return;
    tile.addEventListener('contextmenu',e=>{e.preventDefault();e.stopPropagation();if(editMode)void endEdit(false);else setEditMode(true);});
    icon.addEventListener('pointerdown',e=>{if(e.button!==0||tileSaving||drag||![strip,folderGrid].includes(tile.parentElement))return;skipTile=null;const r=tile.getBoundingClientRect(),inside=tile.parentElement===folderGrid,keys=inside?[...folderGrid.children].filter(t=>!t.hidden).map(t=>t.dataset.key):topOrder.slice();drag={key,x:e.clientX,y:e.clientY,ax:e.clientX-r.left,ay:e.clientY-r.top,id:e.pointerId,active:false,inside,folder:inside?openedFolder:null,keys,slots:slotRects(keys),original:keys.slice(),lastZone:'',outside:false,long:false};drag.longTimer=setTimeout(()=>{if(drag&&!drag.active&&drag.key===key){drag.long=true;setEditMode(true);skipTile=icon;}},520);try{icon.setPointerCapture(e.pointerId);}catch{}});
    icon.addEventListener('pointermove',e=>{const d=drag;if(!d||d.id!==e.pointerId||d.key!==key)return;const dx=e.clientX-d.x,dy=e.clientY-d.y;if(!d.active&&Math.hypot(dx,dy)<7)return;clearTimeout(d.longTimer);d.active=true;tile.classList.add('dragging');tile.style.transform='';const cx=e.clientX-d.ax+(tile.offsetWidth/2),cy=e.clientY-d.ay+(tile.offsetHeight/2);d.lastX=cx;d.lastY=cy;d.pointerX=e.clientX;d.pointerY=e.clientY;
      const bounds=folderPanel.getBoundingClientRect();d.outside=d.inside&&(cy<bounds.top-8||cy>bounds.bottom+8||cx<bounds.left-10||cx>bounds.right+10);folderPanel.classList.toggle('folder-exiting',d.outside);
      const hit=nearestSlot(d.slots,cx,cy);if(d.outside){clearCandidate();d.lastZone='outside';d.pendingTarget=null;}
      else if(hit){const r=hit.rect,occupant=d.keys[hit.index],center=Math.abs(cx-r.x)<Math.min(20,r.width*.28)&&Math.abs(cy-r.y)<Math.min(30,r.height*.36);const zone=hit.index+':'+(center?'center':'edge');if(zone!==d.lastZone){d.lastZone=zone;clearCandidate();d.pendingTarget=null;if(occupant!==key){if(!d.inside&&center&&!folderFor(key))candidate(occupant);else if(d.inside)previewMove(key,occupant,d.keys);else{d.pendingTarget=occupant;d.reorderTimer=setTimeout(()=>{if(drag===d&&d.lastZone===zone){previewMove(key,occupant,d.keys);anchorDraggedTile(d);d.pendingTarget=null;}},180);}}}}
      anchorDraggedTile(d);
    });
    const end=e=>{if(!drag||drag.id!==e.pointerId||drag.key!==key)return;const d=drag;clearTimeout(d.longTimer);const group=d.armed?d.candidate:null,pending=d.candidate||d.pendingTarget;if(!group&&pending&&!d.inside&&d.keys.includes(pending)){const a=d.keys.indexOf(key),b=d.keys.indexOf(pending);if(a!==b)d.keys.splice(b,0,d.keys.splice(a,1)[0]);}clearCandidate();drag=null;folderPanel.classList.remove('folder-exiting');tile.classList.remove('dragging');if(d.active)settleLauncher(d,e.type==='pointerup',group||d.outside);else tile.style.transform='';if(d.active||d.long){skipTile=icon;setTimeout(()=>{if(skipTile===icon)skipTile=null;},300);}if(!d.active)return;
      if(e.type!=='pointerup'){signature='';syncTiles();return;}
      if(d.inside){if(d.outside){const pos=nearestSlot(slotRects(topOrder),d.lastX,d.lastY),target=pos?topOrder[pos.index]:null;void(async()=>{if(!await dashboardUI.perform('dashboardUngroupApp',{id:d.folder,member:key}))return;const anchor=target&&folderFor(target)?folderFor(target).members[0]:target;if(anchor&&anchor!==key&&order.includes(anchor)){const next=order.filter(x=>x!==key);next.splice(next.indexOf(anchor),0,key);await saveTiles(next,hidden);}else{signature='';render();}})();}else{const i=d.original.indexOf(key),j=d.keys.indexOf(key),target=d.original[j];if(i!==j&&target)void dashboardUI.perform('dashboardReorderFolder',{id:d.folder,from:key,to:target});else{signature='';syncTiles();}}return;}
      const next=flatOrder(d.keys);if(group){void(async()=>{if(next.join()!==order.join())await saveTiles(next,hidden);await dashboardUI.perform('dashboardGroupApp',{source:key,target:group});})();}else if(next.join()!==order.join())void saveTiles(next,hidden);else{signature='';syncTiles();}
    };for(const kind of ['pointerup','pointercancel','lostpointercapture'])icon.addEventListener(kind,end);
  }
  for(const key of coreTileKeys){minusFor(key,tiles[key]);bindTileDrag(key,tiles[key]);}for(const parent of [strip,folderGrid])parent.addEventListener('contextmenu',e=>{e.preventDefault();if(editMode)void endEdit(false);else setEditMode(true);});

  function fit() {
    const content = page==='home'?$('.cc-home'):page==='prefs'?$('.cc-sheet'):byId('detail');
    const h=panels[page]?Math.ceil($('.main-content').getBoundingClientRect().height)+60:Math.ceil(content.getBoundingClientRect().height)+2;
    if(h>100 && h!==lastHeight && api) {
      lastHeight=h;
      api.action('miniSize',{height:h}).catch(()=>{lastHeight=0;});
    }
  }
  const resize=new ResizeObserver(fit);
  for(const el of [$('.cc-home'),$('.cc-sheet'),$('.main-content')]) resize.observe(el);
  function showPage(next) {
    window.companionCloseMenu?.();
    if(next===page) {if(panels[next]?.[1]) byId(panels[next][1]).open=true; return;}
    if(next!=='home' && next!=='prefs') previous=page==='prefs'?'prefs':'home';
    const reverse=next==='home'||(next==='prefs' && page!=='home');
    page=next;
    const panel = panels[page];
    byId('cc-live').hidden=!!panel;
    byId('detail').hidden=!panel;
    $('.cc-home').hidden=page!=='home';
    $('.cc-sheet').hidden=page!=='prefs';
    for (const [key,[selector,id]] of Object.entries(panels)) {
      $(selector).hidden=page!==key;
      if(id) byId(id).open=id==='browser-settings'||page===key;
    }
    if(panel) {
      if(next==='room'&&state)void roomAction('roomRefresh',{});
      byId('detail-title').textContent=panel[2];
      byId('detail-back').focus({preventScroll:true});
    } else if(page==='prefs') btn('back').focus({preventScroll:true});
    else btn('prefs').focus({preventScroll:true});
    byId('detail').scrollTop=0;
    $('.cc-shell').scrollTop=0;
    fit();
    if(motion()) {
      const el=panel?$('.main-content'):$(next==='home'?'.cc-home':'.cc-settings');
      el.animate([{opacity:.35,transform:panel?'scale(.975)':'translateX('+(reverse?-18:18)+'px)'},{opacity:1,transform:'none'}],{duration:190,easing:'cubic-bezier(.2,.75,.2,1)'});
    }
  }
  function back() {
    if(page==='home') byId('hide-button').click();
    else showPage(page==='prefs'?'home':previous);
  }
  function updateFeedback() {
    const feedback=byId('mini-feedback');
    const problem=[
      ['proxy',byId('error-text').textContent],
      ['browser',byId('browser-result').classList.contains('failed') && byId('browser-result').textContent],
      ['cisco',byId('cisco-error').textContent],
      ['usage',state?.usage?.status==='error' && byId('usage-status').textContent],
      ['browser',pacMismatch && 'Системный PAC изменён в Windows']
    ].find(pair=>pair[1]);
    const waiting=state?.cisco?.status==='connecting' && state.cisco.statusText;
    const info=!problem&&waiting;
    feedback.dataset.info=String(!!info && state.cisco.stage!=='postureUploadFailed');
    feedback.hidden=!problem&&!info;
    $('.cc-red').hidden=!problem;
    feedback.textContent=feedback.title=problem?.[1] || info || '';
    feedback.dataset.go=problem?.[0] || (info?'cisco':'proxy');
  }
  function updateMini(bucket) {
    const online=state.connection==='connected';
    const pending=['connecting','reconnecting'].includes(state.connection)||state.launching;
    const local=['local','awg'].includes(state.settings.connectionMode);
    const pac=!!state.systemPacActive, vpn=state.cisco?.status==='connected';const dot=byId('companion-live-dot');dot.classList.toggle('live',online||pac||vpn);dot.title=online||pac||vpn?'Есть активные подключения':'Подключения выключены';byId('companion-version').textContent='v'+state.version;
    ui.dataset.theme=document.documentElement.dataset.theme;
    ui.classList.toggle('cc-light',ui.dataset.theme==='light');
    ui.dataset.native=String(!!state.nativeGlass);
    ui.dataset.online=pending?'mixed':online?'on':'off';
    for (const [key,on] of [['connect',online],['pac',pac&&!pacMismatch],['vpn',vpn]]) btn(key).setAttribute('aria-checked',String(on));
    const connect=byId(byId('proxy-connect').hidden?'disconnect-button':'proxy-connect');
    btn('connect').disabled=connect.disabled&&!transportDirty;
    btn('connect').title=pending?'Отменить подключение':online?'Отключить Proxy GPT':'Подключить Proxy GPT и запустить Codex';
    btn('connect').setAttribute('aria-label',btn('connect').title);
    syncTiles();
    btn('connect').classList.toggle('waiting',!!pending);
    btn('launch-editor').disabled=byId('vscode-button').disabled&&!transportDirty;
    byId('editor-launch').disabled=btn('launch-editor').disabled;
    byId('editor-mode').textContent=state.settings.connectionMode==='awg'?'Amnezia Premium':local?state.settings.localProxy.protocol.toUpperCase()+' · 127.0.0.1:'+state.settings.localProxy.port:'VPS через SSH';
    const ciscoButton=byId(byId('cisco-connect').hidden?'cisco-disconnect':'cisco-connect');
    btn('vpn').title='Cisco VPN · '+byId('cisco-status-label').textContent+' · Win+Alt+V';
    btn('vpn').disabled=ciscoButton.disabled && state.cisco?.status!=='unsupported';
    btn('vpn').dataset.live=byId('cisco-error').hidden?'off':'bad';
    btn('vpn').classList.toggle('busy',['checking','connecting','disconnecting'].includes(state.cisco?.status));
    btn('pac').title='Системный прокси · '+byId('system-pac-status').textContent+'';
    btn('pac').disabled=browserBusy||!!state.pacUpdating;
    btn('pac').dataset.live=pacMismatch||byId('browser-result').classList.contains('failed')?'bad':'off';
    for(const [key,id] of [['connect','proxy'],['vpn','cisco'],['pac','browser']]){
      const sw=byId('control-'+id);
      sw.disabled=btn(key).disabled;
      sw.setAttribute('aria-checked',btn(key).getAttribute('aria-checked'));
      sw.title=btn(key).title;
      sw.onclick=()=>{
        if(key==='pac')return byId(state.systemPacActive?'browser-yandex':'browser-chrome').click();
        activate(key);
      };
      if(key==='pac')sw.disabled=byId(state.systemPacActive?'browser-yandex':'browser-chrome').disabled;
    }
    byId('summary-proxy').textContent=state.settings.connectionMode==='awg'?'Amnezia Premium':local?state.settings.localProxy.protocol.toUpperCase()+' · '+state.settings.localProxy.port:'VPS (SSH)';
    byId('summary-browser').textContent=byId('system-pac-status').textContent;
    byId('summary-cisco').textContent=byId('cisco-status-label').textContent;
    const select=byId('bucket-select'), mini=byId('bucket');
    if(mini.dataset.signature!==select.dataset.signature) {
      mini.replaceChildren(...Array.from(select.options,opt=>opt.cloneNode(true)));
      mini.dataset.signature=select.dataset.signature;
    }
    mini.hidden=byId('bucket-row').hidden;
    mini.value=select.value;
    btn('refresh').disabled=byId('refresh-button').disabled;
    btn('refresh').dataset.spin=String(state.usage.status==='loading');
    btn('refresh').title=online?'Обновить лимиты':'Сначала подключите Proxy GPT';
    const stamp=byId('last-good');
    const fetched=new Date(state.usage.data?.fetchedAt);
    const savedTime=Number.isFinite(fetched.getTime())?fetched.toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}):'';
    stamp.hidden=!state.usage.cached||state.usage.status==='stale'||!mini.hidden;
    stamp.textContent=savedTime?'на '+savedTime:'из кэша';
    stamp.title='Последнее успешное обновление. '+(state.usage.error||'Повторная проверка…');
    if(!stamp.hidden)btn('refresh').title=stamp.title;
    for(const [key,selector,fallback] of [['primary','.cc-session','5 часов'],['secondary','.cc-week','Неделя']]) {
      const meter=$(selector), quota=bucket?.[key], value=quota?.remaining;
      const valid=finite(value), pct=valid?clamp(value):0;
      const date=new Date(quota?.resetsAt*1000);
      const stale=!!state.usage.data && ['error','stale'].includes(state.usage.status);
      const reset=date>Date.now()?'до '+(date.toDateString()===new Date().toDateString()?date.toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}):date.toLocaleDateString('ru-RU',{day:'numeric',month:'short'})):'—';
      meter.querySelector('b').textContent=valid?Math.round(pct)+'%':'—';
      meter.querySelector('.cc-details span').textContent=quota?.windowMinutes===300?'5 часов':periodLabel(quota?.windowMinutes,fallback);
      meter.querySelector('.cc-details span+span').textContent=stale?(savedTime?'на '+savedTime:'Устарело'):state.usage.cached&&!mini.hidden?'на '+savedTime:valid?reset:state.usage.status==='loading'?'Загрузка…':'Нет данных';
      meter.querySelector('circle+circle').setAttribute('stroke-dasharray',pct+' 100');
      meter.querySelector('circle+circle').setAttribute('visibility',pct>0?'visible':'hidden');
      meter.classList.toggle('stale',stale);
      meter.title=[byId(key+'-reset').textContent,byId('usage-status').textContent].filter(Boolean).join(' · ');
    }
    renderRooms();renderQuick();
    dashboardUI.render(state,bucket);window.companionSyncSelects?.();
    updateFeedback();
  }
  let roomBusy=false, roomDirty=false, roomChosen='', roomProfileSig='',roomAudioSig='',roomMonitorSig='',monitorDirty=false;
  const roomLabel=n=>n||'Не определена';
  function renderRooms(){
    const info=state.rooms||{profiles:[],devices:[],saved:{}};const active=info.current||'';
    byId('summary-room').textContent=roomLabel(active);byId('room-tile-status').textContent=active?roomLabel(active):'—';
    byId('room-current').textContent=active?'Сейчас: '+roomLabel(active):'Текущий набор мониторов не совпадает с профилем';
    const select=byId('room-select'),profiles=info.profiles||[];const sig=JSON.stringify(profiles);
    if(sig!==roomProfileSig){select.replaceChildren(...profiles.map(p=>new Option(roomLabel(p.name),p.name)));roomProfileSig=sig;if(!profiles.some(p=>p.name===roomChosen))roomChosen=active||profiles[0]?.name||'';}
    if(!roomChosen)roomChosen=active||profiles[0]?.name||'';if(select.value!==roomChosen)select.value=roomChosen;
    const profile=profiles.find(p=>p.name===roomChosen),saved=info.saved?.[roomChosen];byId('room-monitors').textContent=profile?profile.monitors.join(' + ')+(profile.hotkey?' · '+profile.hotkey:''):'';
    const devices=info.devices||[];
    const inv=info.inventory||[],monitorSig=JSON.stringify([roomChosen,profile?.monitorIds,inv]);
    if(monitorSig!==roomMonitorSig&&!monitorDirty){const list=byId('room-monitor-list');list.replaceChildren();const selected=profile?.monitorIds||[];const monitors=[...inv,...selected.filter(id=>!inv.some(m=>m.id===id)).map(id=>({id,label:'Сохранённый монитор (отключён)',active:false}))];for(const m of monitors){const label=document.createElement('label');label.className='monitor-choice';const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.value=m.id;checkbox.checked=selected.includes(m.id);checkbox.onchange=()=>{monitorDirty=true;renderRooms();};const title=document.createElement('span');title.textContent=m.label;const status=document.createElement('small');status.textContent=m.active?'Сейчас включён':'Выключен';label.append(checkbox,title,status);list.append(label);}if(!monitors.length){const empty=document.createElement('p');empty.className='tile-hint';empty.textContent='Не удалось получить список мониторов.';list.append(empty);}roomMonitorSig=monitorSig;}
    const audioSig=JSON.stringify([roomChosen,devices.map(x=>[x.id,x.name,x.type,x.default]),saved]);
    if(audioSig!==roomAudioSig&&!roomDirty){
      for(const [id,key,type] of [['room-in','input','Recording'],['room-out','output','Playback']]){
        const box=byId(id),list=devices.filter(x=>x.type===type);let selected=saved?.[key]??(roomChosen===active?list.find(x=>x.default)?.id||'':'');
        box.replaceChildren(new Option('Не менять',''),...list.map(d=>new Option(window.companionAudioName(d.name),d.id)));
        if(selected&&!list.some(d=>d.id===selected))box.append(new Option('Сохранённое устройство · недоступно',selected));box.value=selected;
      }roomAudioSig=audioSig;
    }
    const locked=roomBusy||info.busy;for(const id of ['room-select','room-in','room-out','room-save','room-use-current','room-apply','room-refresh'])byId(id).disabled=locked||(!profile&&id!=='room-refresh');
    const checked=byId('room-monitor-list').querySelectorAll('input:checked').length;byId('room-save-monitors').disabled=locked||!monitorDirty||!checked;for(const c of byId('room-monitor-list').querySelectorAll('input'))c.disabled=locked;byId('room-apply').disabled=locked||!profile||monitorDirty;
    byId('room-apply').textContent=roomChosen===active?'Применить сохранённый звук':'Переключить комнату';
    const msg=byId('room-notice');if(!roomBusy){msg.textContent=info.error||info.audioError||info.notice||'';msg.hidden=!msg.textContent;msg.classList.toggle('failed',!!(info.error||info.audioError));}
  }
  let quickRoomSig='',quickAudioSig='',quickBusy=false;
  const quickBtn=(title,subtitle,checked,fn)=>{const b=document.createElement('button');b.className='quick-choice';b.type='button';const txt=document.createElement('span'),strong=document.createElement('strong'),small=document.createElement('small');strong.textContent=title;small.textContent=subtitle||'';txt.append(strong,small);const check=document.createElement('span');check.className='quick-check';check.textContent=checked?'✓':'';b.append(txt,check);b.onclick=e=>{e.stopPropagation();fn();};return b;};
  function quickMessage(id,value){const e=byId(id);e.textContent=value;e.hidden=!value;}
  function renderQuick(){const info=state?.rooms||{},room=byId('room-quick-popup'),audio=byId('audio-quick-popup');if(!room.hidden){const sig=JSON.stringify([info.profiles,info.current,quickBusy,info.busy]);if(sig!==quickRoomSig){const list=byId('room-quick-list');list.replaceChildren();for(const p of info.profiles||[]){const b=quickBtn(roomLabel(p.name),'',info.current===p.name,()=>quickRoom(p.name));b.disabled=quickBusy||info.busy;list.append(b);}if(!list.children.length)list.textContent='Нет сохранённых комнат';quickRoomSig=sig;}}
    if(!audio.hidden){const sig=JSON.stringify([info.devices,info.mute,quickBusy,info.busy]);if(sig!==quickAudioSig){const list=byId('audio-quick-list');list.replaceChildren(window.companionAudioControls(info,{select:(kind,id)=>quickAudio('roomQuickAudio',{kind,id}),mute:(kind,muted)=>quickAudio('roomQuickMute',{kind,muted})}));quickAudioSig=sig;}}

  }
  async function quickRoom(name){if(quickBusy)return;quickBusy=true;quickMessage('room-quick-message','Переключаем…');renderQuick();try{const result=await action('roomApply',{name});if(result.confirmFallback){if(!window.confirm('Windows не принимает точную раскладку мониторов. Применить упрощённую?'))return;await action('roomApply',{name,allowFallback:true});}state=await api.getState();byId('room-quick-popup').hidden=true;quickMessage('room-quick-message','');}catch(e){setError(e.message);}finally{quickBusy=false;render();}}
  async function quickAudio(name,payload){if(quickBusy)return;quickBusy=true;quickMessage('audio-quick-message','Переключаем…');renderQuick();try{await action(name,payload);state=await api.getState();quickMessage('audio-quick-message','Звук переключён.');}catch(e){quickMessage('audio-quick-message',e.message);setError(e.message);}finally{quickBusy=false;render();}}
  async function openQuick(which){const room=byId('room-quick-popup'),audio=byId('audio-quick-popup');if(which==='room'){room.hidden=!room.hidden;audio.hidden=true;quickRoomSig='';quickMessage('room-quick-message','');}else{audio.hidden=!audio.hidden;room.hidden=true;quickAudioSig='';quickMessage('audio-quick-message','');}renderQuick();fit();if((which==='room'&&!room.hidden)||(which==='audio'&&!audio.hidden)){try{await action('roomRefresh');state=await api.getState();render();}catch(e){quickMessage(which+'-quick-message',e.message);}}}
  byId('room-tile-status').onclick=e=>{e.stopPropagation();if(editMode||quickBusy)return;byId('audio-quick-popup').hidden=true;const info=state?.rooms||{};window.companionChoose(byId('room-tile-status'),(info.profiles||[]).map(p=>({id:p.name,name:roomLabel(p.name),default:info.current===p.name})),'Комната',name=>void quickRoom(name));};byId('room-quick-close').onclick=e=>{e.stopPropagation();byId('room-quick-popup').hidden=true;};byId('audio-quick-close').onclick=e=>{e.stopPropagation();byId('audio-quick-popup').hidden=true;};
  async function roomAction(name,payload){if(roomBusy)return;roomBusy=true;renderRooms();const msg=byId('room-notice');msg.hidden=false;msg.textContent='Выполняем…';try{let result=await action(name,payload);if(result.confirmFallback){if(!window.confirm('Windows не принимает точную раскладку мониторов. MonSwitch может применить упрощённую. Продолжить?'))return;await action(name,{...payload,allowFallback:true});}if(name==='roomSave'){roomDirty=false;roomAudioSig='';}if(name==='roomSaveMonitors'){monitorDirty=false;roomMonitorSig='';}state=await api.getState();}catch(e){msg.textContent=e.message;msg.classList.add('failed');const latest=await api.getState().catch(()=>null);if(latest)state=latest;}finally{roomBusy=false;render();}}
  byId('room-select').onchange=e=>{roomChosen=e.target.value;roomDirty=false;roomAudioSig='';monitorDirty=false;roomMonitorSig='';renderRooms();};
  for(const id of ['room-in','room-out'])byId(id).onchange=()=>{roomDirty=true;};
  byId('room-refresh').onclick=()=>{roomDirty=false;roomAudioSig='';monitorDirty=false;roomMonitorSig='';void roomAction('roomRefresh',{});};
  byId('room-save-monitors').onclick=()=>void roomAction('roomSaveMonitors',{name:roomChosen,ids:[...byId('room-monitor-list').querySelectorAll('input:checked')].map(e=>e.value)});
  byId('room-apply').onclick=()=>void roomAction('roomApply',{name:roomChosen});
  byId('room-save').onclick=()=>void roomAction('roomSave',{name:roomChosen,input:byId('room-in').value,output:byId('room-out').value});
  byId('room-use-current').onclick=()=>{roomDirty=true;const devices=state.rooms?.devices||[];byId('room-in').value=devices.find(x=>x.type==='Recording'&&x.default)?.id||'';byId('room-out').value=devices.find(x=>x.type==='Playback'&&x.default)?.id||'';};
  function activate(key) {
    if(key==='back') return back();
    if(key==='mini') return byId('hide-button').click();
    if(key==='prefs') return showPage('prefs');
    if(!state) return;
    if(key==='theme') return byId(ui.dataset.theme==='dark'?'theme-light':'theme-dark').click();
    if(key==='refresh') return byId('refresh-button').click();
    if(key==='pac') {
      const button=byId(state.systemPacActive?'browser-yandex':'browser-chrome');
      if(button.disabled || browserDirty || pacMismatch) return showPage('browser');
      return button.click();
    }
    if(key==='vpn') {
      const b=byId(byId('cisco-connect').hidden?'cisco-disconnect':'cisco-connect');
      if(b.disabled) return showPage('cisco');
      return b.click();
    }
    if(key==='open-audio')return void openQuick('audio');
    if(key==='launch-telemost') return void runAction('launchTelemost',{}, {busy:false});
    if(key==='launch-editor') {
      if(transportDirty) return showPage('proxy');
      return byId('vscode-button').click();
    }
    if(key==='connect' && !byId('disconnect-button').hidden) return byId('disconnect-button').click();
    if(transportDirty) return showPage('proxy');
    if(key==='connect')byId('proxy-connect').click();
  }
  ui.addEventListener('click',event=>{
    const b=event.target.closest('button');
    if(!b||b.disabled) return;
    if(b===skipTile){skipTile=null;return;}
    if(b.dataset.folderId){openFolder(b.dataset.folderId);return;}
    if(editMode&&b.closest('.tile'))return;
    if(b.dataset.go){if(b.dataset.go==='dashboard')dashboardUI.choosePane('catalog');showPage(b.dataset.go);}
    else if(b.dataset.do==='launch-custom')void dashboardUI.perform('dashboardLaunchApp',{id:b.dataset.appId});
    else if(b.dataset.do)activate(b.dataset.do);
  });
  byId('bucket').addEventListener('change',event=>{selectedBucket=event.target.value;renderUsage();});
  byId('detail-back').addEventListener('click',back);
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!event.repeat){if(!byId('launcher-catalog-popup').hidden){byId('launcher-catalog-popup').hidden=true;return;}if(!byId('audio-quick-popup').hidden||!byId('room-quick-popup').hidden){byId('audio-quick-popup').hidden=true;byId('room-quick-popup').hidden=true;return;}if(openedFolder){closeFolder();return;}if(editMode){void endEdit(true);return;}if(dashboardUI.cancelEdit()){return;}back();}});



  byId('browser-settings').querySelector('summary').addEventListener('click',e=>e.preventDefault());
  const dashboardUI=window.createCompanionDashboard({action,goHome:()=>showPage('home'),goRoom:()=>showPage('room'),refresh:()=>activate('refresh'),openAudio:()=>openQuick('audio'),audioSelect:(kind,id)=>quickAudio('roomQuickAudio',{kind,id}),audioMute:(kind,muted)=>quickAudio('roomQuickMute',{kind,muted}),openLauncherCatalog,onChanged:async()=>{state=await api.getState();render();},fit});
  async function init() {
    if (!api) {
      setError('Это интерфейс приложения. Откройте Codex Companion, чтобы подключиться.');
      byId('connect-button').disabled = true;
      byId('vscode-button').disabled = true;
      byId('refresh-button').disabled = true;
      return;
    }
    api.onState(next => { state = next; render(); });
    try {
      state = await api.getState();
      byId('remember-password').checked = state?.settings?.rememberPassword !== false;
      render();
    } catch (error) { setError(error.message); }
  }
  void init();
})();
