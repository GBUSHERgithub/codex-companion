'use strict';

const sitePanel = (() => {
  const byId = id => document.getElementById('sites-' + id);
  const root = document.querySelector('[data-page=sites]');
  const tabs = root.querySelectorAll('[data-sites-tab]');
  const list = byId('list'), search = byId('search'), input = byId('domain');
  const paths = { ai:'VPS для AI', main:'Основной VPS', normal:'Как в Windows' };
  const labels = { active:'Включено', off:'Выключено', waiting:'Ожидание', error:'Ошибка', busy:'Обновление…' };
  const symbols = {
    claude:['#d37150','M12 2v20M2 12h20M5 5l14 14M5 19 19 5M8 3l8 18M3 8l18 8M3 16l18-8M8 21l8-18'],
    gemini:['#547de9','M12 1Q13 11 23 12Q13 13 12 23Q11 13 1 12Q11 11 12 1Z',true],
    perplexity:['#128586','M12 2v20M4 7l8-5 8 5H4v10h4M20 7v10h-4M4 14l8-7 8 7M8 11v10l4-4 4 4V11'],
    youtube:['#ef2c3c','M9 6v12l9-6Z',true],
    telegram:['#269fdd','M2 11 22 3l-4 18-7-5 7-9-10 8Z',true],
    instagram:['#dc3877','M8 3h8q5 0 5 5v8q0 5-5 5H8q-5 0-5-5V8q0-5 5-5ZM16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M17.5 6.5v.5'],
    facebook:['#2370db','M9 23v-9H6v-4h3V8q0-6 6-6h3v4h-2q-2 0-2 2v2h4l-1 4h-3v9Z',true],
    threads:['#242731','M20 9q-1-6-8-6-9 0-9 9t9 9q8 0 8-6 0-4-8-4-4 0-4 3 0 2 3 2 5 0 5-5T9 8'],
    whatsapp:['#1cab69','M4 18a9 9 0 1 1 4 2l-5 1Z M9 8q-2 0 1 4t6 3l-2-1M9 8l1 2'],
    x:['#252631','M4 4h5l11 16h-4Zm0 16 7-8m2-2 6-6'],
    linkedin:['#116dae','in'], snapchat:['#f2be25','S'], spotify:['#14965c','M4 8q8-3 16 1M5 12q7-2 13 1M6 16q5-2 11 1'],
    twitch:['#8452de','M4 3h17v12l-6 5h-4l-4 3v-3H4ZM11 8v5M16 8v5'],
    reddit:['#ee5828','r/'], tiktok:['#23222b','M14 16a5 5 0 1 1-5-5m5 5V3q1 6 7 6'],
    signal:['#3974dc','M4 18A9 9 0 1 1 8 20L3 21Z'], viber:['#7864bf','V']
  };
  let groups = [], saved, draft, status = {}, tab = 'groups', pending = '', checked;

  function node(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text) e.textContent = text;
    return e;
  }
  function icon(id, label) {
    const mark = node('span','sites-icon');
    mark.setAttribute('aria-hidden','true');
    if (id) mark.dataset.brand = id;
    if (id === 'chatgpt' || id === 'discord' || id === 'copilot') {
      const img = node('img');
      img.src = '../assets/' + id + '.png';
      img.alt = '';
      mark.append(img);
    } else if (symbols[id]) {
      const [color, data, solid] = symbols[id];
      mark.style.backgroundColor = color;
      if (data.length <= 3) mark.textContent = data;
      else {
        const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
        svg.setAttribute('viewBox','0 0 24 24');
        const path = document.createElementNS(svg.namespaceURI,'path');
        path.setAttribute('d',data);
        if (solid) path.setAttribute('fill','currentColor');
        svg.append(path);
        mark.append(svg);
      }
    } else mark.textContent = label[0].toUpperCase();
    return mark;
  }
  function routeSelect(label, route, onChange) {
    const wrap = node('span','sites-route');
    const select = node('select');
    select.setAttribute('aria-label','Маршрут для ' + label);
    for (const [value,text] of Object.entries(paths)) select.add(new Option(text, value));
    select.value = wrap.dataset.route = route;
    select.addEventListener('change', () => {
      wrap.dataset.route = select.value;
      onChange?.(select.value);
    });
    wrap.append(select);
    return wrap;
  }
  const addRoute = routeSelect('нового сайта','main');
  byId('add').before(addRoute);
  function message(value='') {
    byId('message').textContent = value;
    byId('message').hidden = !value;
  }
  function dirty() { return !!draft && JSON.stringify(draft) !== JSON.stringify(saved); }
  function statusView() {
    const busy = !!(pending || status.busy);
    const mode = busy ? 'busy' : status.error ? 'error' : status.waiting ? 'waiting' :
      status.active ? 'active' : status.enabled ? 'waiting' : 'off';
    const summary = byId('summary');
    summary.dataset.mode = root.dataset.mode = mode;
    const label = mode==='waiting' && status.active ? 'Частично' : labels[mode];
    summary.textContent = mode==='active' ? 'Вкл. · '+status.count : mode==='off' ? 'Выкл.' : label;
    if (root.hidden) return;
    const changing = dirty();
    const locked = busy || !draft;
    byId('state').textContent = pending==='sitesSave' ? 'Сохраняем…' : pending==='sitesCheck' ? 'Проверяем…' :
      label + (mode==='active' ? ' · '+status.count+' через VPS' : '');
    byId('hint').textContent = status.error || status.waiting ||
      (status.cached ? 'Остальные сайты используют сохранённые правила Windows.' : 'Для остальных сайтов действуют правила Windows.');
    byId('enabled').setAttribute('aria-checked',String(!!status.enabled));
    byId('enabled').title = status.enabled ? 'Вернуть правила Windows' : 'Применить выбранные правила в Windows';
    byId('hint').title = 'Для защиты рабочих адресов задайте COMPANION_PROTECTED_DOMAINS перед запуском. Укажите домены через запятую, например corp.example.org,office.example.org. Они и их поддомены сохранят правила Windows.';
    byId('refresh').dataset.spin = String(busy);
    byId('total').textContent = draft?.custom.length || 0;
    byId('reset').hidden = !changing;
    byId('save').textContent = pending==='sitesSave' ? 'Сохраняем…' : 'Сохранить';
    byId('count').textContent = !draft ? '' : changing ? 'Есть изменения' :
      tab==='custom' ? draft.custom.length+' из 50 сайтов' : 'Через VPS · '+[...Object.values(draft.groups),...draft.custom.map(r=>r.route)].filter(r=>r!=='normal').length;
    for (const control of root.querySelectorAll('button, select')) {
      control.disabled = control === byId('refresh') ? busy : locked;
    }
    byId('save').disabled = locked || !changing;
    byId('check').disabled = locked || !input.value.trim();
    byId('add').disabled = locked || !input.value.trim() || draft.custom.length>=50;
    input.readOnly = locked;
    if (tab==='custom' && draft?.custom.length>=50) input.placeholder = 'Добавлено 50 сайтов';
    else input.placeholder = 'Домен или ссылка';
  }
  function changed() {
    checked = null;
    message();
    statusView();
  }
  function renderList() {
    list.replaceChildren();
    if (!draft || tab==='check') return;
    const custom = tab==='custom';
    const query = search.value.trim().toLowerCase();
    const items = custom ? draft.custom : groups.filter(g=>[g.label,...g.domains].some(x=>x.toLowerCase().includes(query)));
    for (const item of items) {
      const name = custom ? item.host : item.label;
      const row = node('div','sites-row');
      const title = node('span','sites-name',name);
      title.title = custom ? name : item.domains.join('\n');
      const picker = routeSelect(name,custom?item.route:draft.groups[item.id],value=>{
        if (custom) item.route = value;
        else draft.groups[item.id] = value;
        changed();
      });
      row.append(icon(item.id,name),title,picker);
      if (custom) {
        const remove = node('button','cc-action sites-remove');
        remove.setAttribute('aria-label','Удалить '+name);
        remove.title = 'Удалить';
        remove.innerHTML = '<svg aria-hidden="true"><use href="#cc-delete"/></svg>';
        remove.onclick = () => {
          draft.custom = draft.custom.filter(c=>c!==item);
          row.remove();
          if (!draft.custom.length) renderList();
          changed();
        };
        row.append(remove);
      }
      list.append(row);
    }
    if (!items.length) list.append(node('div','sites-empty',custom?'Добавь домен и выбери его маршрут.':'Ничего не найдено'));
  }
  function view() {
    root.dataset.tab = tab;
    for (const button of tabs) button.setAttribute('aria-pressed',String(button.dataset.sitesTab===tab));
    search.parentNode.hidden = tab!=='groups';
    byId('inputs').hidden = tab==='groups';
    byId('add').hidden = addRoute.hidden = tab!=='custom';
    byId('check').hidden = tab!=='check';
    list.hidden = tab==='check';
    const preview = byId('preview');
    preview.hidden = tab!=='check';
    preview.replaceChildren();
    if (checked) {
      const path = node('b','sites-result',paths[checked.route]);
      path.dataset.route = checked.route;
      preview.append(node('span','',checked.host),path,node('small','','По выбранным правилам'));
    } else preview.append(node('small','','Проверка доступна и при выключенной маршрутизации.'));
    renderList();
    statusView();
  }
  function hostOnly(raw) {
    const value = raw.trim();
    const authority = value.replace(/^https?:\/\//i,'').split(/[/?#]/,1)[0];
    if (!authority || /[\s\\@]/.test(authority)) return '';
    try {
      const url = new URL(value.includes('://')?value:'https://'+value);
      if (url.username || url.password || !['https:','http:'].includes(url.protocol)) return '';
      return url.hostname;
    } catch { return ''; }
  }
  async function request(name, enabled=status.enabled) {
    if (pending || (status.busy && name!=='sitesRead')) return;
    const isCheck = name==='sitesCheck';
    const host = isCheck ? hostOnly(input.value) : '';
    if (isCheck && !host) return message('Введи домен или ссылку без логина и пароля.');
    if (isCheck) input.value = host;
    pending = name;
    message();
    statusView();
    try {
      const payload = isCheck ? {input:host,rules:draft} : name==='sitesSave' ? {enabled:!!enabled,rules:draft} : {};
      const result = await window.companion.action(name,payload);
      if (!result?.ok) return message(result?.error || 'Не удалось применить правила.');
      if (isCheck) {
        if (tab==='custom') {
          if (draft.custom.some(item=>item.host===result.host)) return message('Сайт уже добавлен. Выбери маршрут в списке.');
          draft.custom.unshift({host:result.host,route:addRoute.dataset.route});
          input.value='';
          checked=null;
          list.scrollTop=0;
        } else checked = result;
      } else {
        status = result.sites;
        groups = result.groups;
        if (name==='sitesSave' || !dirty()) {
          saved = result.rules;
          draft = structuredClone(saved);
          checked = null;
        }
      }
      view();
    } catch {
      message('Не удалось получить ответ от Компаньона.');
    } finally {
      pending='';
      statusView();
    }
  }
  for (const b of tabs) b.onclick = () => { tab=b.dataset.sitesTab; message(); view(); list.scrollTop=0; };
  byId('enabled').onclick = () => request('sitesSave',!status.enabled);
  byId('refresh').onclick = () => request('sitesRefresh');
  byId('save').onclick = () => request('sitesSave');
  byId('reset').onclick = () => { draft=structuredClone(saved); changed(); view(); };
  byId('add').onclick = byId('check').onclick = () => request('sitesCheck');
  search.oninput = () => { renderList(); list.scrollTop=0; statusView(); };
  input.oninput = () => { checked=null; message(); if(tab==='check') view(); else statusView(); };
  input.onkeydown = e => {
    if (e.key==='Enter' && !e.isComposing) { e.preventDefault(); byId(tab==='check'?'check':'add').click(); }
  };
  return {
    update(sites) { if (sites) { status=sites; statusView(); } },
    open(filter) {
      if(filter) { tab='groups'; list.scrollTop=0; }
      search.value=filter || '';
      view(); request('sitesRead');
    }
  };
})();
