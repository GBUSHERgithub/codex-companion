'use strict';
const $ = (s, parent = document) => parent.querySelector(s);
const all = s => Array.from(document.querySelectorAll(s));
const ui = $('.cc-ui');
const api = window.companion;
const text = (s, t) => { const e = $(s); if (e.textContent !== String(t)) e.textContent = t; };
const hide = (s,v) => { $(s).hidden = !!v; };
const el = (tag, cls, content) => {
  const item = document.createElement(tag);
  if (cls) item.className = cls;
  if (content != null) item.textContent = content;
  return item;
};
const check = (s,v) => all(s).forEach(b => b.setAttribute('aria-checked', String(!!v)));
const pressed = (s,v) => $(s).setAttribute('aria-pressed', String(!!v));
const labels = {
  home:'Компаньон', prefs:'Настройки', general:'Запуск и виджет', ai:'Codex и ChatGPT', main:'Основной VPS',
  sites:'Сайты и маршруты', quality:'Качество связи', journal:'Журнал и ошибки', event:'Событие', password:'Пароль VPS',
  key:'Ключ SSH', edit:'Настройки VPS', cisco:'Cisco VPN', ciscoEdit:'Профиль Cisco', trust:'Проверка ключа'
};
const names = {ai:'Отдельный VPS',main:'Основной VPS',app:'Компаньон',cisco:'Cisco VPN'};
const apps = {codex:'Codex',copilot:'Microsoft Copilot',vscode:'VS Code',discord:'Discord',vpn:'Cisco VPN'};
const settingNames = {win:'launchAtLogin',bootCodex:'autoConnect',bootDiscord:'autoDiscord',pinned:'showWidget'};
const active = r => r.connection === 'connected';
const waiting = r => ['connecting','reconnecting'].includes(r.connection) || r.busy;
const ai = () => state.codexRoute.enabled;
const selected = () => ai() ? 'ai' : 'main';
const route = key => key === 'ai' ? state.codexRoute : {...state,server:state.settings.server, fingerprint:state.serverFingerprint};
const serverFor = key => key === 'codex' ? selected() : 'main';
const info = (r) => waiting(r) ? r.statusText : active(r) ? 'Подключено' : r.connection === 'error' ? 'Ошибка подключения' : 'Отключено';
const clock = ms => new Date(ms).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
const shortDate = ms => new Date(ms).toLocaleDateString('ru-RU',{day:'numeric',month:'short'});
const rememberGroup = $('[data-setting=store]').parentNode;
let state, bucketId, timer, promptResolve, lastFocus, menu, lastJournal, source, launchTarget;
let nav = ['home'], net = 'ai', profile = 'ai', filterErrors = false, remember = true, draft;
const current = () => nav.at(-1);
const fromProfile = () => ['ai','main'].includes(current());
const cancelled = Symbol();

function notice(message, error = false) {
  clearTimeout(timer);
  text('.cc-notice span',message);
  hide('[data-do=view-log]',!error || current()==='journal');
  hide('.cc-notice',false);
  timer = setTimeout(() => hide('.cc-notice',true),error?6700:2700);
}
function close() {
  if (promptResolve) { const end = promptResolve; promptResolve=null; end(false); }
  for (const sel of ['.cc-drawer','.cc-shade','.cc-guard','.cc-context']) hide(sel,true);
  $('.cc-home').inert = $('.cc-sheet').inert = false;
  $('.cc-state').setAttribute('aria-expanded','false');
  if (lastFocus?.isConnected) lastFocus.focus({preventScroll:true});
  lastFocus = null;
}
function modal(sel) {
  close();
  lastFocus = document.activeElement;
  hide('.cc-notice',true);
  $('.cc-home').inert = $('.cc-sheet').inert = true;
  if (sel!=='.cc-drawer') hide('.cc-shade',false);
  else $('.cc-state').setAttribute('aria-expanded','true');
  hide(sel,false);
  $('button', $(sel)).focus({preventScroll:true});
}
function confirmAction(body,label,title = 'Задачи Codex') {
  text('#cc-guard-title',title);
  text('.cc-guard-body',body);
  text('[data-do=proceed]',label);
  modal('.cc-guard');
  return new Promise(resolve => { promptResolve = resolve; });
}
async function run(name, payload={}) {
  let res = await api.action(name,payload);
  if (res?.guard) {
    const {body,label,token,title} = res.guard;
    if (!await confirmAction(body,label,title)) throw cancelled;
    res = await api.action(name,{...payload,approval:token});
  }
  if (!res?.ok) throw new Error(res?.error || (res?.guard ? 'Подтверждение истекло. Повтори действие.' : 'Действие не выполнено.'));
  return res;
}
function handleError(e) {
  if (e!==cancelled) notice(e?.message || 'Действие не выполнено.',true);
}
function go(page,back=false,siteFilter='') {
  close();
  hide('.cc-notice',true);
  if (page==='home') nav=['home'];
  else if (!back && page!==current()) nav.push(page);
  if (page!=='trust' && page!=='edit') { draft=null; $('#password').value=''; }
  if (page!=='password') $('#changePassword').value='';
  if (page!=='ciscoEdit') { $('#vpn-password').value=''; $('#vpn-totpInput').value=''; }
  if (fromProfile()) { profile=page; net=page==='ai'?selected():'main'; }
  if (page==='quality' && !ai()) net='main';
  if (page==='edit') {
    const r = route(profile);
    if (!back) {
      $('#host').value=r.server?.host||'';
      $('#port').value=r.server?.port||22;
      $('#username').value=r.server?.username||'';
      $('#password').value='';
      remember=true;
    }
    $('[data-do=save]').parentNode.before(rememberGroup);
  }
  if (page==='password') {
    remember=true;
    $('#rememberSlot').append(rememberGroup);
    hide('[data-do=forget]',!route(profile).hasPassword);
  }
  if (page==='ciscoEdit') {
    for (const k of ['server','username','group','cliPath']) $('#vpn-'+k).value=state.cisco[k]||'';
    for (const k of ['password','totpInput']) $('#vpn-'+k).placeholder=state.cisco.configured?'Оставить прежний':'';
    hide('[data-do=forgetCisco]',!state.cisco.configured);
  }
  hide('.cc-home',page!=='home');
  hide('.cc-sheet',page==='home');
  text('.cc-title',labels[page]);
  for (const p of all('[data-page]')) p.hidden=p.dataset.page!==(fromProfile()?'profile':page);
  $('.cc-shell').scrollTop=0;
  render(state);
  if (page==='sites') sitePanel.open(siteFilter);
}
function back() { if (nav.length>1) nav.pop(); go(current(),true); }
function updateUsage() {
  const buckets=state.usage.data?.buckets || [];
  const bucket=buckets.find(b=>b.id===bucketId) || buckets.find(b=>b.id==='codex') || buckets[0];
  const select=$('#bucket');
  select.hidden=buckets.length<2;
  const list=JSON.stringify(buckets.map(b=>[b.id,b.name]));
  if (select.dataset.items!==list) {
    select.replaceChildren(...buckets.map(b=>new Option(b.name||b.id,b.id)));
    select.dataset.items=list;
  }
  select.value=bucket?.id||'';
  $('[data-do=refresh]').dataset.spin=String(state.usage.status==='loading');
  $('[data-do=refresh]').disabled=state.usage.status==='loading';
  for (const [key,sel,label] of [['primary','.cc-session','5 часов'],['secondary','.cc-week','Неделя']]) {
    const v=bucket?.[key], m=$(sel), min=v?.windowMinutes;
    const ok=Number.isFinite(v?.remaining);
    const remaining=ok?Math.min(100,Math.max(0,v.remaining)):null;
    const percent=Math.round(remaining);
    const stale=ok && (['stale','error'].includes(state.usage.status) || state.codexConnected===false);
    const depleted=ok && !stale && remaining<=15;
    const low=ok && !stale && remaining>15 && remaining<=30;
    const until=v?.resetsAt*1000;
    const period=!min?label:min===10080?'Неделя':min===300?'5 часов':min%1440===0?min/1440+' дн.':min%60===0?min/60+' ч':min+' мин';
    const date=until>Date.now()?'до '+(new Date(until).toDateString()===new Date().toDateString()?clock(until):shortDate(until)):'';
    const when=stale?'Устарело':ok?date||'—':state.usage.status==='loading'?'Загрузка…':'Нет данных';
    text(sel+' .cc-details span',period);
    text(sel+' .cc-details span+span',when);
    text(sel+' b',ok?percent+'%':'—');
    $('circle+circle',m).setAttribute('stroke-dasharray',(remaining??0)+' 100');
    $('circle+circle',m).setAttribute('visibility',remaining>0?'visible':'hidden');
    m.classList.toggle('stale',stale);
    m.classList.toggle('low',low);
    m.classList.toggle('depleted',depleted);
    const warning=depleted?(remaining===0?'Лимит исчерпан':'Критически мало'):low?'Мало осталось':'';
    const valueText=[ok?percent+'%':'',warning,when==='—'?'':when].filter(Boolean).join(' · ');
    m.title=[period,ok?percent+'%':'',warning,stale?'Последние данные':'',state.usage.error ||
      (ok && date?'Сброс '+shortDate(until)+' в '+clock(until):ok?'':when)].filter(Boolean).join(' · ');
    m.setAttribute('role',ok?'meter':'img');
    m.setAttribute('aria-label',ok?period:period+' · '+when);
    if (ok) {
      m.setAttribute('aria-valuemin','0');
      m.setAttribute('aria-valuemax','100');
      m.setAttribute('aria-valuenow',String(remaining));
      m.setAttribute('aria-valuetext',valueText);
    } else {
      m.removeAttribute('aria-valuemin');
      m.removeAttribute('aria-valuemax');
      m.removeAttribute('aria-valuenow');
      m.removeAttribute('aria-valuetext');
    }
  }
}
function updateProfile() {
  const dedicated=profile==='ai', r=route(dedicated?selected():'main');
  const shared=dedicated&&!ai();
  hide('.cc-hero-ai',!dedicated);
  hide('.cc-hero-main',dedicated);
  hide('[data-page=profile] .cc-switcher',!dedicated);
  hide('.cc-connection-box',shared);
  hide('.cc-shared',!shared);
  text('.cc-profile-apps', dedicated?'Codex, ChatGPT и лимиты':ai()?'VS Code, Discord и голос':'Все приложения');
  check('[data-do=server]',active(r));
  text('.cc-connection-label',r.server?info(r):'Не настроен');
  text('[data-do=edit]',r.server?'Изменить':'Настроить');
  $('.cc-connection-label').classList.toggle('connected',active(r));
  pressed('[data-do=separate]',ai());
  pressed('[data-do=shared]',!ai());
  text('.cc-host',r.server?.host||'—');
  text('.cc-user',r.server?.username||'—');
  text('.cc-port',r.server?.port||'—');
  text('[data-do=password] strong',r.hasPassword?'••••••••':r.hasSession?'До выхода':'Не сохранён');
  text('.cc-key-status',r.fingerprint?'Сохранён':'Нет ключа');
  text('#fingerprint',r.fingerprint||'Ключ не сохранён.');
  text('[data-do=test] span',!r.server?'Настроить VPS':active(r)?'Проверить связь':'Подключить');
  hide('#voice',dedicated);
  const v=state.voice || {}, issue=state.voiceService;
  const status={ready:'Подключён',error:'Ошибка',starting:'Подключаем…',waiting:'Ожидание звонка'};
  text('#voiceText',issue?.title || (!active(r)?'Отключён':status[v.status]||'Автоматически')+(v.status==='ready'&&Number.isFinite(v.pingMs)?' · '+Math.round(v.pingMs)+' мс':''));
  text('#voiceNote',issue?.message || (v.status==='error'?v.message:'')||'');
  hide('[data-do=repairVoice]',!issue?.repairable);
  $('[data-do=repairVoice]').disabled=!!issue?.busy;
}
function updateQuality() {
  const r=route(net), q=state.quality[net];
  hide('[data-page=quality] .cc-switcher',!ai());
  for (const k of ['main','ai']) pressed('[data-net='+k+']',net===k);
  text('.cc-used-by',net==='ai'?'Codex и ChatGPT':ai()?'VS Code и Discord':'Все приложения');
  text('.cc-health',active(r)&&q.at&&q.ms===null?'Нет ответа':info(r));
  text('.cc-lag',Number.isFinite(q.ms)?q.ms+' мс':'—');
  hide('[data-do=measure]',!active(r));
  hide('[data-do=retry]',active(r));
  check('[data-do=auto]',state.mini[net==='ai'?'autoAI':'autoMain']);
  const plot=$('.cc-plot'), max=Math.max(50,...q.samples.map(s=>s.ms))*1.1;
  const now=Date.now(), svg=(name,attrs)=>{
    const node=document.createElementNS('http://www.w3.org/2000/svg',name);
    for (const [k,v] of Object.entries(attrs)) node.setAttribute(k,v);
    plot.append(node);
  };
  plot.replaceChildren();
  let prev;
  for (const sample of q.samples) {
    const x=Math.max(1,Math.min(318,318-(now-sample.at)/1800000*316)), y=69-sample.ms/max*65;
    if (prev && sample.at-prev.at<65000 && !q.outages.some(o=>o.at>=prev.at && o.at<=sample.at))
      svg('path',{d:`M${prev.x} ${prev.y} L${x} ${y}`,'stroke-width':2});
    svg('circle',{cx:x,cy:y,r:1.8,fill:'currentColor'});
    prev={x,y,at:sample.at};
  }
  const list=$('.cc-cuts');
  list.replaceChildren(...q.outages.map(o=>{
    const dur=o.durationMs, secs=Math.max(1,Math.round(dur/1000));
    const row=el('div','',shortDate(o.at)+' · '+clock(o.at));
    row.append(el('time','',dur===null?'Нет связи':secs<60?secs+' с':Math.floor(secs/60)+' мин '+secs%60+' с'));
    return row;
  }));
  if (!list.childElementCount) list.append(el('div','empty','Обрывов не зафиксировано'));
}
function updateJournal(issues) {
  const recent=state.quality.events;
  const warnings=issues.map(([where,more])=>({where,more,title:'Требует внимания',error:true}));
  const events=[...warnings,...recent].filter(e=>!filterErrors||e.error);
  text('.cc-count',warnings.length+recent.filter(e=>e.error).length);
  pressed('[data-do=all]',!filterErrors);
  pressed('[data-do=errors]',filterErrors);
  const mark=JSON.stringify(events);
  if (mark===lastJournal) return;
  lastJournal=mark;
  const list=$('.cc-events');
  list.replaceChildren(...events.map(e=>{
    const row=el('button'), badge=$('.cc-summary .cc-ind').cloneNode(true), label=el('span','cc-stack');
    badge.className='cc-ind'+(e.error?' fault':'');
    $('use',badge).setAttribute('href',e.error?'#cc-alert':'#cc-check');
    label.append(el('b','',e.title),el('small','',names[e.where]));
    row.append(badge,label,el('time','',e.at?clock(e.at):'Сейчас'));
    row.onclick=()=>{
      source=e.where;
      text('.cc-event-title',e.title);
      text('.cc-event-meta',names[e.where]+(e.at?' · '+shortDate(e.at)+' в '+clock(e.at):''));
      text('.cc-description',e.more || e.title);
      $('.cc-summary .cc-ind').replaceWith(badge.cloneNode(true));
      hide('[data-do=source]',source==='app');
      text('[data-do=source] span',names[source]);
      go('event');
    };
    return row;
  }));
  if (!events.length) list.append(el('div','empty',filterErrors?'Ошибок нет':'Событий пока нет'));
}
function render(s) {
  state=s;
  sitePanel.update(s.sites);
  ui.dataset.theme=s.settings.theme;
  ui.classList.toggle('cc-light',s.settings.theme==='light');
  ui.dataset.glass=s.mini.glass?'on':'off';
  ui.dataset.native=String(!!s.nativeGlass);
  const c=s.cisco, a=s.codexRoute, vpn=c.status==='connected', vpnBusy=['checking','connecting','disconnecting'].includes(c.status);
  const routes=ai()?[s,a]:[s], allOn=routes.every(active), someOn=routes.some(active);
  ui.dataset.online=allOn?'on':someOn?'mixed':'off';
  check('[data-do=connect]',allOn);
  const firstSetup=!s.settings.server && !ai();
  $('[data-do=routes]').setAttribute('aria-label',firstSetup?'Настроить VPS':'Подключения');
  text('.cc-state-text',firstSetup?'Настроить VPS':routes.some(waiting)?'Подключение…':allOn?'Подключено':someOn?'Частично':'Отключено');
  const issues=[
    ['app',s.sites?.error && 'Проверь настройки в разделе «Сайты и маршруты».'],
    ['main',s.error],['ai',a.error],['cisco',c.error],['app',s.usage.error],['main',s.voiceService?.message],
    ['main',s.voice?.status==='error'&&s.voice.message],['app',['stale','error'].includes(s.tasks.status)&&'Список задач Codex недоступен.']
  ].filter(row=>row[1]);
  for (const dot of all('.cc-red')) dot.hidden=!issues.length;
  for (const key of ['codex','vscode','discord']) {
    const r=route(serverFor(key)), button=$('[data-do='+key+']');
    const busy=launchTarget===key || waiting(r) || (s.launching&&s.launchTarget===key);
    const error=r.connection==='error'||(key==='codex' && (a.error||s.usage.error)) || (s.launchTarget===key&&s.error)
      || (key==='discord' && (s.voiceService || s.voice?.status==='error'));
    button.dataset.live=busy?'busy':error?'bad':s.apps?.[key]&&active(r)?'on':'off';
    button.title=apps[key]+(busy?' · Подключение':error?' · Ошибка':s.apps?.[key]&&active(r)?' · Открыто':'');
  }
  const copilot=$('[data-do=copilot]');
  const ready=ai() && active(a) && s.apps?.copilot;
  const pendingRoute=launchTarget==='copilot' || (ai() && waiting(a));
  const failedRoute=(s.apps?.copilotOpen && !ready) || (ai() && a.connection==='error');
  copilot.dataset.live=pendingRoute?'busy':failedRoute?'bad':ready?'on':'off';
  copilot.title='Microsoft Copilot · '+(ready?'Запущен через VPS для AI':failedRoute?'Проверь подключение к VPS для AI':'Открыть приложение через VPS для AI');
  check('[data-do=vpn],[data-setting=vpn]',vpn);
  $('[data-do=vpn]').dataset.live=c.error?'bad':vpnBusy?'busy':vpn?'on':'off';
  $('.cc-vpn-switch').classList.toggle('busy',vpnBusy);
  for (const node of all('.cc-vpn-note')) node.textContent=vpnBusy?c.statusText:vpn?'Подключён':c.error?'Ошибка':'Выключен';
  for (const k of ['ai','main']) {
    const r=route(k==='ai'?selected():k), indicator=$('[data-status='+k+']');
    check('[data-setting='+k+']',active(r));
    indicator.className='cc-ind'+(r.connection==='error'?' fault':active(r)?'':' off');
    $('use',indicator).setAttribute('href',r.connection==='error'?'#cc-alert':active(r)?'#cc-check':waiting(r)?'#cc-refresh':'#cc-minus');
    indicator.title=info(r);
  }
  hide('[data-setting=ai]',!ai());
  text('.cc-main-line',ai()?'VS Code и Discord':'Все приложения');
  text('.cc-ai-name',ai()?'Отдельный VPS':'Основной VPS');
  text('.cc-others',ai()?'VS Code, Discord и голос':'Все приложения и голос');
  check('[data-setting=glass]',s.mini.glass);
  check('[data-setting=store]',remember);
  for (const [k,id] of Object.entries(settingNames)) check('[data-setting='+k+']',s.settings[id]);
  updateUsage();
  if (fromProfile()||current()==='key') updateProfile();
  if (current()==='quality') updateQuality();
  if (current()==='journal') updateJournal(issues);
  if (current()==='general') {
    text('#version','Компаньон '+s.version);
    for (const key of ['desktopPath','cliPath']) {
      text('#'+key,s.settings[key]||'Автоматически');
      $('#'+key).title=s.settings[key]||'';
    }
  }
  if (current()==='cisco') {
    text('#vpnServer',c.server||'—'); text('#vpnUser',c.username||'—');
    text('#vpnPass',c.hasPassword?'••••••••':'Не сохранён');
    text('#vpnTotp',c.hasTotp?'Настроены':'Нет');
    text('#vpnIssue',c.error||'');
    check('[data-setting=chain]',c.connectBeforeCodex);
    hide('[data-do=cancelCisco]',!vpnBusy);
    text('[data-do=editCisco]',c.configured?'Изменить':'Настроить');
  }
  ui.hidden=false;
}

async function connect(key, on, payload={}) {
  const r=route(key);
  if (!on) return run(key==='ai'?'disconnectCodexServer':'disconnect');
  if (!r.server) { if (current()!==key) go(key); go('edit'); throw cancelled; }
  if (!payload.password && !r.hasPassword && !r.hasSession) {
    if (current()!==key) go(key);
    go('password');
    throw cancelled;
  }
  await run(key==='ai'?'connectCodexServer':'connectMain',payload);
}
async function toggleConnection(key) {
  close();
  const r=route(key);
  return connect(key,!(active(r)||waiting(r)));
}
async function measure(key) {
  if (!active(route(key))) return connect(key,true);
  const result=await run('measure',{route:key});
  notice(names[key]+' · '+result.ms+' мс');
}
async function toggleVpn() {
  close();
  if (!state.cisco.configured && state.cisco.status!=='connected') {
    if(current()!=='cisco') go('cisco');
    go('ciscoEdit');
    return;
  }
  await run(state.cisco.status==='connected'?'disconnectCisco':'connectCisco');
}
async function launch(key,alternate=false) {
  if (key==='vpn') return toggleVpn();
  if (launchTarget) return;
  launchTarget=key;
  render(state);
  try {
    if (key==='copilot' && !alternate) {
      if (!ai()) {
        go('ai');
        return notice('Для Copilot включи отдельный VPS для AI.');
      }
      const server=route('ai');
      if (!active(server)) {
        if (waiting(server)) return notice('VPS для AI подключается…');
        await connect('ai',true);
      }
      await run('openCopilotApp');
      setTimeout(()=>api.action('checkApps').catch(()=>{}),1000);
      return;
    }
    if (key==='copilot') {
      const target=state.sites?.copilot || 'ai';
      if (!state.sites?.enabled || (target==='ai' && !ai())) {
        go('sites',false,'Copilot');
        return notice(!state.sites?.enabled?'Включи маршрутизацию «В браузерах».':'Выбери доступный VPS для Copilot.');
      }
      if (target!=='normal' && !active(route(target))) {
        if (waiting(route(target))) return notice('VPS подключается…');
        await connect(target,true);
      }
      return await run('openCopilot');
    }
    const k=serverFor(key), r=route(k);
    if (!active(r)) await connect(k,true);
    if (!alternate) {
      const result=await run('focusApp',{app:key});
      if (result.focused) return;
      if (key==='codex' && result.active) {
        const task=state.tasks.items.find(t=>t.status!=='done');
        if (task) return run('openTask',{id:task.id});
        notice('Codex уже открыт');
        return;
      }
      if (key==='codex' && result.unknown) throw new Error('Не удалось проверить окно Codex. Перезапуск доступен в меню значка.');
      if (key==='codex' && result.codexOpen) throw new Error('Codex открыт с другим подключением. Выбери «Перезапустить» в меню значка.');
    }
    const action=key==='codex'?(k==='ai'?'connectSeparateCodex':'connect'):key==='vscode'?'connectVSCode':'connectDiscord';
    await run(action,key==='vscode'&&alternate?{newWindow:true}:{});
    notice(apps[key]+' · Запуск');
    setTimeout(()=>api.action('checkApps'),1000);
  } finally { launchTarget=null; render(state); }
}
function context(key) {
  menu=key;
  $('.cc-menu-head img').src=$('[data-do='+key+'] img').src;
  text('.cc-menu-head b',apps[key]);
  const copilot=key==='copilot';
  $('[data-do=launch] use').setAttribute('href',copilot?'#cc-windows':'#cc-forward');
  $('[data-do=restart] use').setAttribute('href',copilot?'#cc-globe':'#cc-restart');
  $('[data-do=profile] use').setAttribute('href',copilot?'#cc-control':'#cc-server');
  if (copilot) {
    text('.cc-menu-head small','VPS для AI');
    text('[data-do=launch] span','Открыть приложение');
    text('[data-do=restart] span','Открыть в браузере');
    text('[data-do=profile] span','Маршрут сайта');
  } else {
    text('.cc-menu-head small',key==='vpn'?'Win + Alt + V':names[serverFor(key)]);
    text('[data-do=profile] span',key==='vpn'?'Настройки Cisco':names[serverFor(key)]);
    text('[data-do=launch] span',key==='vpn'?state.cisco.status==='connected'?'Отключить':'Подключить':'Открыть');
    text('[data-do=restart] span',key==='codex'?'Перезапустить':key==='vpn'?'Обновить состояние':key==='vscode'?'Новое окно':'Голос Discord');
  }
  modal('.cc-context');
}
async function setting(key) {
  if (key==='store') { remember=!remember; check('[data-setting=store]',remember); return; }
  if (key==='ai'||key==='main') return toggleConnection(key);
  if (key==='vpn') return toggleVpn();
  if (key==='chain') {
    if (!state.cisco.configured) { go('ciscoEdit'); return; }
    return run('saveCisco',{connectBeforeCodex:!state.cisco.connectBeforeCodex});
  }
  if (key==='glass') return run('saveMini',{key,value:!state.mini.glass});
  const name=settingNames[key];
  if (name) await run('saveSettings',{[name]:!state.settings[name]});
}
function credentials(id) {
  const password=$(id).value;
  if (!password) throw new Error('Введи пароль VPS.');
  return {password,remember};
}
async function probe(editing) {
  const r=route(profile);
  if (!editing && !r.server) return go('edit');
  const address=editing?{host:$('#host').value.trim(),port:Number($('#port').value),username:$('#username').value.trim()}:
    {host:r.server.host,port:r.server.port,username:r.server.username};
  if (editing) credentials('#password');
  const check=await run(profile==='ai'?'probeCodexServer':'probeServer',address);
  if (!editing) {
    if (check.fingerprint!==r.fingerprint) throw new Error('Ключ SSH изменился. Проверь отпечаток у провайдера.');
    notice('Ключ SSH совпадает');
    return;
  }
  if (current()!=='edit') return;
  draft={challenge:check.challenge,profile};
  text('#observed',address.username+'@'+address.host+' · '+address.port+'\n'+check.fingerprint);
  go('trust');
}
function returnToProfile() {
  nav=nav.slice(0,nav.lastIndexOf(profile)+1);
  go(profile,true);
}
async function saveProfile() {
  if (!draft || profile!==draft.profile) throw new Error('Снова проверь адрес и ключ сервера.');
  const payload={...credentials('#password'),challenge:draft.challenge};
  await run(profile==='ai'?'configureCodexServer':'configureServer',payload);
  if (profile==='main') await run('connectMain',{password:payload.password,remember:payload.remember});
  returnToProfile();
  notice('Сервер подключён');
}
async function changeMode(separate) {
  if (ai()===separate) return;
  if (separate&&!state.codexRoute.server) { go('edit'); return; }
  if (!await confirmAction('Новый маршрут начнёт действовать для приложения после перезапуска Codex. Сохранённые данные обоих VPS останутся на месте.','Сменить VPS','Подключение Codex')) return;
  await run('enableCodexServer',{enabled:separate});
  net=separate?'ai':'main';
  await connect(net,true);
  notice('Маршрут изменён. Перезапуск Codex доступен в меню значка.');
}
async function dispatch(act) {
  switch(act) {
    case 'close': case 'dismiss': case 'keep': return close();
    case 'proceed': { const end=promptResolve; promptResolve=null; close(); end?.(true); return; }
    case 'back': return back();
    case 'routes': return !state.settings.server&&!ai()?connect('main',true):modal('.cc-drawer');
    case 'prefs': return go('prefs');
    case 'mini': return run('hide');
    case 'theme': return run('saveSettings',{theme:state.settings.theme==='dark'?'light':'dark'});
    case 'connect': {
      const keys=ai()?['ai','main']:['main'];
      if (keys.every(k=>active(route(k)))) return run('disconnectAll');
      if (keys.some(k=>waiting(route(k)))) return modal('.cc-drawer');
      const results=await Promise.allSettled(keys.filter(k=>!active(route(k))).map(k=>connect(k,true)));
      const failed=results.find(v=>v.status==='rejected'&&v.reason!==cancelled);
      if (failed) throw failed.reason;
      return;
    }
    case 'codex': case 'copilot': case 'vscode': case 'discord': case 'vpn': return launch(act);
    case 'launch': close(); return launch(menu);
    case 'restart':
      close();
      if (menu==='vpn') return run('refreshCisco');
      if (menu==='discord') return go('main');
      return launch(menu,true);
    case 'profile':
      if (menu==='copilot') return go('sites',false,'Copilot');
      return go(menu==='vpn'?'cisco':menu==='codex'?'ai':'main');
    case 'refresh':
      if (!state.codexConnected) await connect(selected(),true);
      await run('refresh');
      if(state.usage.error) throw new Error(state.usage.error);
      if(state.usage.status==='ready') notice('Лимиты обновлены');
      return;
    case 'panel': return run('showWidget');
    case 'hide-notice': return hide('.cc-notice',true);
    case 'view-log': case 'menu-logs': filterErrors=act==='view-log'; return go('journal');
    case 'source': return go(source);
    case 'all': case 'errors': filterErrors=act==='errors'; return render(state);
    case 'copyDiagnostics': await run('copyDiagnostics'); notice('Диагностика скопирована'); return;
    case 'measure': return measure(net);
    case 'retry': return connect(net,true);
    case 'auto': {
      const key=net==='ai'?'autoAI':'autoMain';
      return run('saveMini',{key,value:!state.mini[key]});
    }
    case 'server': return toggleConnection(profile==='ai'?selected():'main');
    case 'test': return measure(profile);
    case 'shared': case 'separate': return changeMode(act==='separate');
    case 'key': case 'edit': case 'password': return go(route(profile).server?act:'edit');
    case 'verify': return probe(false);
    case 'save': return probe(true);
    case 'trust': return saveProfile();
    case 'authenticate':
      await connect(profile,true,credentials('#changePassword'));
      returnToProfile();
      return notice('Подключение проверено');
    case 'forget':
      if (await confirmAction('Для следующего подключения потребуется ввести пароль заново.','Удалить',names[profile])) {
        await run(profile==='ai'?'forgetCodexPassword':'forgetPassword');
        back();
      }
      return;
    case 'editCisco': return go('ciscoEdit');
    case 'forgetCisco':
      if (await confirmAction('Удалить сохранённый профиль Cisco вместе с паролем и секретом одноразовых кодов?','Удалить','Cisco VPN')) {
        await run('forgetCisco'); back();
      }
      return;
    case 'saveCisco': {
      const values={};
      for (const k of ['server','username','group','cliPath','password','totpInput']) values[k]=$('#vpn-'+k).value;
      await run('saveCisco',values); back(); return notice('Профиль Cisco сохранён');
    }
    case 'repairVoice': case 'openLogs': case 'refreshCisco': case 'cancelCisco': case 'quit':
    case 'chooseDesktop': case 'chooseCli': return run(act);
  }
}
let hold, preventClick;
for (const b of all('.cc-app')) {
  const menuHere=()=>{ preventClick=b; context(b.dataset.do); };
  b.addEventListener('contextmenu',e=>{e.preventDefault();clearTimeout(hold);menuHere();});
  b.addEventListener('pointerdown',e=>{
    clearTimeout(hold); preventClick=null;
    if(e.button===0) hold=setTimeout(menuHere,480);
  });
  for(const ev of ['pointerleave','pointercancel','pointerup']) b.addEventListener(ev,()=>clearTimeout(hold));
}
for(const b of all('[data-tooltip]')) b.title=b.dataset.tooltip;
const pending = new Set();
ui.addEventListener('click',async e=>{
  if (e.target.matches('.cc-shade,.cc-drawer')) return close();
  const b=e.target.closest('button');
  if(!b||b.disabled||pending.has(b)) return;
  if (preventClick===b) { preventClick=null; return; }
  const {go:next,do:act,net:server,setting:key}=b.dataset;
  pending.add(b);
  try {
    if (next) { if (next==='journal') filterErrors=false; go(next); }
    else if (server) { net=server; updateQuality(); }
    else if (key) await setting(key);
    else if (act) await dispatch(act);
  } catch(err) { handleError(err); }
  finally { pending.delete(b); }
});
$('#bucket').addEventListener('change',e=>{bucketId=e.target.value;updateUsage();});
document.addEventListener('keydown',event=>{
  if (event.key==='Escape') {
    if (!$('.cc-shade').hidden||!$('.cc-drawer').hidden) close();
    else if (!$('.cc-notice').hidden) hide('.cc-notice',true);
    else if (current()==='home') run('hide').catch(handleError);
    else back();
  }
  if(event.key==='Enter' && event.target.matches('input')) {
    const action={edit:'save',password:'authenticate',ciscoEdit:'saveCisco'}[current()];
    if(action) $('[data-do='+action+']').click();
  }
});
let lastHeight=0;
$('.cc-shell').addEventListener('scroll',e=>e.target.classList.toggle('scrolled',e.target.scrollTop>2));
const sizeObserver = new ResizeObserver(()=>{
  if(ui.hidden) return;
  const h=Math.ceil($(current()==='home'?'.cc-home':'.cc-sheet').getBoundingClientRect().height+2);
  if(h!==lastHeight) {lastHeight=h; api.action('miniSize',{height:h}).catch(handleError);}
});
sizeObserver.observe($('.cc-home'));
sizeObserver.observe($('.cc-sheet'));
api.onState(render);
api.getState().then(render).catch(handleError);
