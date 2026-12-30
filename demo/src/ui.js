'use strict';
const $=(sel,el=document)=>el.querySelector(sel),$$=(sel,el=document)=>Array.from(el.querySelectorAll(sel));
const elRoot=$('#root'),overlay=$('#overlay');
const role=new URLSearchParams(location.search).get('role')||'main';
const call=window.demo.call;
let s,page='overview',modal='',query='',filter='all',siteTest='',scenario='',expanded=false,focusApp='',currentChoice=null,inside=false,searchTerm='',previousMain='',testTimer,toastTimer,compactPage=0,flashTimer,reloadKey=0;
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function i(k,n=18,cls=''){return `<svg class="ico ${cls}" width="${n}" height="${n}" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true">${window.glyphs[k]||window.glyphs.CircleHelp}</svg>`}
function attr(k,d){return `data-do="${k}" ${d!==undefined?`data-v="${esc(d)}"`:''}`}
function btn(k,label,icon='',c='',v,title=''){return `<button type="${k==='submit'?'submit':'button'}" ${attr(k,v)} class="btn ${c}" ${title?`title="${esc(title)}"`:''}>${icon?i(icon,16):''}${esc(label)}</button>`}
function iconBtn(k,icon,title,v,cls=''){return `<button type="button" ${attr(k,v)} class="ib ${cls}" title="${esc(title)}" aria-label="${esc(title)}">${i(icon,17)}</button>`}
function toggle(k,v,on,label){return `<button class="switch" ${attr(k,v)} aria-label="${esc(label)}" role="switch" aria-checked="${!!on}"><b></b></button>`}
function img(a,size=36){
 const x=typeof a==='string'?{id:a}:a;const id=x.id;
 const stock=['codex','copilot','vscode','discord','chatgpt','cisco','icon'];
 const src=stock.includes(id)&&!x.web&&!x.linked?'../assets/'+id+'.png':/^data:image\/png;base64,[a-z0-9+/=]+$/i.test(x.icon||'')?x.icon:'';
 return `<span class="appimg ${id==='chatgpt'?'chatgpt':''}" style="--sz:${size}px">${src?`<img src="${src}" alt="">`:`<span class="fallback ${x.web?'mint':''}">${x.web?i('Globe',size*.6):esc((x.name||'A')[0].toUpperCase())}</span>`}</span>`;
}
function brand(){return `<div class="brand">${img('icon',32)}<b>Companion</b><em>DEMO</em></div>`}
function winBar(wide=false){return `<div class="controls">${wide?iconBtn('theme',s.prefs.light?'Moon':'Sun','Сменить тему'):''}${iconBtn('frame','Minus','Свернуть','min')}${iconBtn('frame','Square','Развернуть','max')}${iconBtn('frame','X','Закрыть демо','close','close')}</div>`}
function title(text,desc,buttons=''){return `<div class="page-title"><div><h1>${esc(text)}</h1><p>${esc(desc)}</p></div><div class="actions">${buttons}</div></div>`}
const names={overview:['LayoutDashboard','Обзор'],apps:['LayoutGrid','Приложения'],sites:['Globe','Сайты'],servers:['Server','Подключения'],health:['Activity','Диагностика'],prefs:['Settings','Настройки'],about:['CircleHelp','Помощь']};
function routeName(r){return r==='system'?'Как в Windows':s.servers.find(x=>x.id===r)?.name||'Без сервера'}
function routeTag(r){return `<span class="badge ${r}" title="${esc(routeName(r))}"><b></b>${esc(routeName(r))}</span>`}
function routeSelect(r,id='',label='Маршрут'){return `<select aria-label="${esc(label)}" name="route" class="select ${r}" ${id?`data-route="${esc(id)}"`:''}>${[...s.servers.map(a=>a.id),'system'].map(x=>`<option value="${x}" ${x===r?'selected':''}>${esc(routeName(x))}</option>`).join('')}</select>`}
function section(label,more=''){return `<div class="section"><h2>${esc(label)}</h2>${more}</div>`}
function row(icon,label,desc,control,cls=''){return `<div class="row ${cls}"><span class="symbol">${i(icon,18)}</span><div class="copy"><b>${esc(label)}</b><small>${esc(desc)}</small></div>${control}</div>`}
function field(name,label,value='',placeholder='',extra='',hint=''){return `<label class="field"><span>${esc(label)}</span><input required name="${name}" value="${esc(value)}" placeholder="${esc(placeholder)}" ${extra}>${hint?`<small>${esc(hint)}</small>`:''}</label>`}
function notice(text,icon='Info',cls=''){return `<div class="notice ${cls}">${i(icon,17)}<span>${esc(text)}</span></div>`}
function mainNav(){
 return `<div class="frame"><aside>${brand()}<nav>${Object.entries(names).filter(([k])=>k!=='about').map(([k,[icon,label]],ix)=>`${ix===4?'<div class="rule"></div>':''}<button ${attr('go',k)} class="nav-item ${k===page?'selected':''}">${i(icon)}${label}${k==='apps'?`<small>${s.apps.length}</small>`:k==='health'&&s.fault?'<b class="dot bad"></b>':''}</button>`).join('')}</nav>
 <div class="fill"></div>
 <div class="side-note"><div>${i('FlaskConical',17)}<b>Деморежим</b></div><p>VPS, маршруты и лимиты показаны на примере. Сеть Windows не меняется.</p>${btn('scenarios','Сценарии','SlidersHorizontal','text')}</div>
 <button class="nav-item ${page==='about'?'selected':''}" ${attr('go','about')}>${i('CircleHelp')}Помощь<small>1.0.0</small></button></aside>
 <div class="work"><div class="topbar"><div class="crumb">${i(names[page][0],15)}${esc(names[page][1])}</div><div class="fill"></div>${page==='overview'?'':btn('frame','Mini','PanelTop','ghost tiny','mini')}${iconBtn('frame','PanelBottom','Скрыть демо в области уведомлений','tray')}${iconBtn('theme',s.prefs.light?'Moon':'Sun','Сменить тему')}${winBar()}</div><main class="canvas"></main></div></div>`;
}
function onboard(){
 const n=s.step;
 const head=`<div class="welcome-head">${brand()}${winBar(true)}</div>`;
 if(!n)return `<div class="welcome">${head}<div class="splash">
 <div class="hero-copy"><div class="kicker"><b></b> ВЕРСИЯ 1.0.0</div>
 <h1>Ваши приложения.<br><span>Ваши маршруты.</span></h1>
 <p>Соберите личную панель для работы. Добавьте программы, распределите их по серверам и проверьте настройки в деморежиме.</p>
 <div class="actions">${btn('step','Начать настройку','ArrowRight','primary reverse big',1)}${btn('step','Открыть демо','','ghost big',4)}</div>
 ${btn('import','Импортировать профиль','FileUp','text')}</div>
 <div class="orbits"><div class="halo"></div><div class="orbit o1"></div><div class="orbit o2"></div><div class="orbit o3"></div>
 <div class="medallion">${img('icon',133)}</div>
 ${['codex','copilot','discord','vscode','chatgpt'].map((id,j)=>`<div class="sat sat${j}">${img(id,39)}</div>`).join('')}<span class="star st1">✦</span><span class="star st2">✦</span><span class="star st3">✦</span></div></div>
 <div class="safe">${i('ShieldCheck',17)} Демо хранит данные отдельно и не меняет рабочие подключения.</div></div>`;
 let body='';
 if(n===1)body=`<h1>Как подключаться?</h1><p>Выберите пример. Менять схему и названия серверов можно в любое время.</p>
 <div class="modes">${[[1,'Server','Один VPS','Общий сервер для выбранных программ и сайтов.'],[2,'Layers','Два VPS','Выделенный маршрут для AI и основной для остальных.'],[0,'Monitor','Без VPS','Только запуск программ, панель Mini и виджет.']].map(([num,icon,label,desc])=>`<button class="mode ${s.servers.length===num?'selected':''}" ${attr('mode',num)}>${i(icon,28)}<span class="radio">${s.servers.length===num?i('Check',14):''}</span><b>${label}</b><p>${desc}</p></button>`).join('')}</div>
 ${s.servers.length?`<div class="actions wrap examples">${s.servers.map(t=>btn('server',t.name+' · '+t.host,'Pencil','tiny',t.id)).join('')}</div>`:''}${notice('Демо проверит адрес и порт без подключения. Пароли и ключи не нужны.','ShieldCheck')}${btn('import','Выбрать профиль команды','FileUp','text')}`;
 if(n===2)body=`<div class="between"><div><h1>Что добавить в Mini?</h1><p>Выбрано ${s.apps.length} из 128. Новые программы можно добавлять и после настройки.</p></div>${btn('choose','Свой .exe','FolderPlus')}</div><div class="wizardlist">${pickers(true)}</div>`;
 if(n===3)body=`<h1>Проверьте настройки</h1><p>Маршруты можно изменить в разделе «Приложения».</p><div class="block summary">
 ${row('Server','Подключения',s.servers.map(t=>t.name).join('  ·  ')||'Только Windows',i('Check',19,'green'))}
 ${row('LayoutGrid','Приложения',s.apps.length?s.apps.slice(0,4).map(a=>a.name).join(', ')+(s.apps.length>4?'…':''):'Можно добавить позже',i('Check',19,'green'))}
 ${row('Globe','Правила сайтов',s.prefs.sites?s.sites.length+' в демопрофиле':'Приостановлены',i('Check',19,'green'))}
 ${row('PanelRight','Боковой виджет','Отдельный пример лимитов слева на экране',toggle('pref','widget',s.prefs.widget,'Показывать виджет'))}</div>
 ${notice('Кнопка запуска открывает настоящую программу только после подтверждения. Маршруты остаются демонстрационными.')}`;
 return `<div class="welcome">${head}<div class="stepper">${['Подключения','Приложения','Завершение'].map((x,j)=>`<button ${attr('step',j+1)} ${j+1>n?'disabled':''} class="step ${j+1<=n?'active':''}"><b>${j+1<n?i('Check',14):j+1}</b>${x}</button>`).join('<hr>')}</div><div class="wizard canvas">${body}</div><div class="foot">${btn('step','Назад','ChevronLeft','ghost',n-1)}<div class="fill"></div>${btn('step','Настроить позже','','text',4)}${btn('step',n===3?'Открыть Companion':'Далее','ArrowRight','primary reverse',n+1)}</div></div>`;
}
function pickers(wizard=false){
 const sorted=s.catalog.slice().sort((a,b)=>Number(!!b.path)-Number(!!a.path));
 const list=wizard?[...sorted,...s.apps.filter(a=>!s.catalog.some(c=>c.id===a.id))]:sorted.filter(v=>!s.apps.some(a=>a.id===v.id));
 return `<div class="catalog-status">${s.scanBusy?i('LoaderCircle',16,'spin')+' Поиск установленных программ…':s.issue?esc(s.issue):i('Monitor',16)+' Найдено на компьютере · '+sorted.filter(v=>v.path).length}${btn('scan','Обновить','RefreshCw','text')}</div>
 <div class="picker">${list.map(a=>{
 const on=s.apps.some(x=>x.id===a.id);
 return `<button ${attr(on?'unpick':'pick',a.id)} class="choice ${on?'selected':''}" data-search="${esc(a.name)}">${img(a,30)}<span class="copy"><b>${esc(a.name)}</b><small>${a.path?'На компьютере':a.web?'В браузере':'Шаблон'}</small></span><span class="radio">${i(on?'Check':'Plus',14)}</span></button>`;
 }).join('')}</div>${!list.length?'<p>Все найденные программы уже добавлены.</p>':''}`;
}
function ring(value,label,color){
 const c=value<=15?'var(--red)':value<=30?'var(--amber)':color;
 return `<div class="gauge"><div class="wheel" style="--arc:${value*3.6}deg;--ring:${c}"><b>${value}%</b></div><div><b>${label}</b><small>осталось</small></div></div>`;
}
function gauges(){return ring(s.limits[0],'5 часов','var(--mint)')+ring(s.limits[1],'Неделя','var(--violet)')}
function tile(a,size=40){
 return `<button ${attr('app',a.id)} data-app="${a.id}" class="tile" title="${esc(a.name+' · '+routeName(a.route))}">${img(a,size)}<b class="dot ${a.route===s.fault?'bad':a.running?'ok':''}"></b></button>`;
}
function active(id){return !!s.online[id]&&s.fault!==id}
function allOn(){return !!s.servers.length&&s.servers.every(a=>active(a.id))}
function status(){return !s.servers.length?'Без VPS':s.fault?'Обрыв связи':allOn()?'Подключено':s.servers.some(a=>active(a.id))?'Частично':'Отключено'}
function mini(){
 const pinned=s.apps.filter(a=>a.pinned),chunks=Math.max(1,Math.ceil(pinned.length/10));compactPage=Math.min(compactPage,chunks-1);
 return `<div class="mini"><div class="between mini-top">${s.servers.length?toggle('toggle','all',allOn(),'Все подключения'):i('Monitor',18)}<b>${status()}</b><em>DEMO</em><div class="fill"></div>${pinned.length>=5?iconBtn('library','Plus','Добавить приложение'):''}${iconBtn('frame','Settings','Настройки','show')}${iconBtn('frame','Minus','Скрыть Mini','close')}</div>
 <div class="tiles">${pinned.slice(compactPage*10,compactPage*10+10).map(a=>tile(a,36)).join('')}${pinned.length<5?iconBtn('library','Plus','Добавить в Mini',null,'tile add'):''}</div>
 ${chunks>1?`<div class="between pager">${iconBtn('prev','ChevronLeft','Назад')}<small>${compactPage+1} / ${chunks}</small>${iconBtn('next','ChevronRight','Вперёд',chunks)}</div>`:''}
 <div class="between limtitle"><b>Остаток лимитов</b>${iconBtn('widget','PanelRight','Виджет')}</div><div class="gauges">${gauges()}</div></div>`;
}
function widget(){
 const val=Math.min(...s.limits),state=s.task;
 const text=state==='working'?'В работе':state==='waiting'?'Нужна проверка':'Готово';
 return `<div class="widget ${expanded?'open':''} ${state}"><div class="between"><div class="widget-logo">${img('codex',29)}${state==='working'?'':`<b>${state==='done'?'✓':'!'}</b>`}</div>${expanded?`<b>Codex</b><em>DEMO</em><div class="fill"></div>${iconBtn('collapse','Minus','Свернуть')}${iconBtn('widget','X','Скрыть')}`:''}</div>${expanded?`<div class="gauges">${gauges()}</div><button ${attr('frame','show')} class="sample-task">${i(state==='working'?'LoaderCircle':state==='waiting'?'CircleAlert':'Check',16)}<span>Пример задачи<small>${text} · 02:04</small></span>${i('ChevronRight',14)}</button>`:`<button ${attr('expand')} class="percent ${val<=15?'red':val<=30?'amber':''}">${val}%</button>`}</div>`;
}
