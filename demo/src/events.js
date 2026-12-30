'use strict';
function closeModal(){modal='';overlay.replaceChildren();focusApp='';currentChoice=null;searchTerm=''}
function errorHint(err){const text=String(err?.message||err).replace(/^Error:\s*/,'');const box=$('.form-error');if(box){box.textContent=text;box.hidden=false}else toast(text,true)}
function toast(text,bad=false){
 clearTimeout(toastTimer);const t=$('#toasts');t.innerHTML=`<div class="toast ${bad?'red':''}">${i(bad?'CircleAlert':'Check',17)}${esc(text)}</div>`;
 toastTimer=setTimeout(()=>t.replaceChildren(),3200);
}
function render(reset=false){
 document.body.className=`${role}body ${s.prefs.light?'light':''} ${s.prefs.glass?'glass':''} ${s.prefs.animate?'':'still'}`;
 const current=$('.canvas'),savedY=reset?0:current?.scrollTop||0;
 const fieldName=document.activeElement?.name;
 const cursor=fieldName==='search'?document.activeElement.selectionStart:null;
 if(role==='mini'){elRoot.innerHTML=mini();call('frame',{name:'resize',value:Math.ceil($('.mini').getBoundingClientRect().height)});return}
 if(role==='widget'){elRoot.innerHTML=widget();return}
 if(s.step!==4){elRoot.innerHTML=onboard();if(!reset)elRoot.querySelector('.canvas,.splash')?.classList.add('nofade')}
 else{elRoot.innerHTML=mainNav();const c=$('.canvas');c.innerHTML=views[page]();if(!reset)c.classList.add('nofade')}
 const scroller=$('.canvas');if(scroller)scroller.scrollTop=savedY;
 if(!modal&&fieldName==='search'&&!reset){const el=$('input[name=search]');if(el){el.focus();el.setSelectionRange(cursor,cursor)}}
 if(s.step===4)applyFilter();
}
async function refresh(){
 const id=++reloadKey;const data=await call('state');if(id!==reloadKey)return;s=data;render();
 if(modal==='library')library(true);
}
async function change(k,d={},text='',reset=false){
 const id=++reloadKey;const next=await call(k,d);
 if(id!==reloadKey)return refresh();
 s=next;render(reset);if(text)toast(text);return s;
}
function go(v){
 if(!Object.hasOwn(views,v))return;
 closeModal();query='';filter='all';page=v;siteTest='';
 if(s.step!==4)return change('step',{step:4},'',true);
 render(true);
}
function applyFilter(){
 const needle=query.toLowerCase().trim();let visible=0;
 $$('.app-row,.site').forEach(row=>{
   const attr=filter==='pinned'||filter==='local'?filter:null;
   row.hidden=!(row.dataset.search.toLowerCase().includes(needle)&&(!attr||row.dataset[attr]==='true'));
   if(!row.hidden)visible++;
 });
 if($('#noapps'))$('#noapps').hidden=visible>0;
}
function pop(id,h,sub,body,wide=false){
 modal=id;overlay.innerHTML=`<div class="shade"><section role="dialog" aria-modal="true" class="dialog ${wide?'wide':''}" aria-label="${esc(h)}">
 <div class="between"><h2>${esc(h)}</h2><div class="fill"></div>${iconBtn('cancel','X','Закрыть')}</div>
 ${sub?`<p>${esc(sub)}</p>`:''}<div class="form-error" hidden></div>${body}</section></div>`;
 const input=$('.dialog input');if(input)input.focus();else $('.dialog button')?.focus();
}
function confirmBox(h,desc,k,label='Подтвердить',v='',danger=false){
 pop('confirm',h,desc,`<div class="end">${btn('cancel','Отмена','','ghost')}${btn(k,label,'',danger?'danger':'primary',v)}</div>`);
}
function formEnd(label='Сохранить',back='cancel'){return `<div class="end">${btn(back,'Отмена','','ghost')}${btn('submit',label,'','primary')}</div>`}
function library(keep=false){
 if(!keep){currentChoice=null;searchTerm=''}
 const scroll=keep?$('.dialog')?.scrollTop:0;
 pop('library','Добавить приложение','Выберите программу, укажите файл или создайте значок для сайта.',`
 <div class="duo add-methods"><button ${attr('choose')} class="method">${i('FolderPlus',24)}<div class="copy"><b>Выбрать .exe</b><small>Программа на этом ПК</small></div>${i('ChevronRight',15)}</button>
 <button ${attr('web')} class="method">${i('Globe',24)}<div class="copy"><b>Веб-приложение</b><small>Сайт в браузере</small></div>${i('ChevronRight',15)}</button></div>
 ${search('Поиск в каталоге','catalog',searchTerm)}
 ${pickers(false)}<p id="catalogempty" hidden>Ничего не найдено. Выберите файл .exe выше.</p>`,true);
 const input=$('input[name=catalog]');input.setSelectionRange(searchTerm.length,searchTerm.length);filterCatalog();
 if(scroll)$('.dialog').scrollTop=scroll;
}
function filterCatalog(){
 const options=$$('.dialog .choice');
 for(const button of options)button.hidden=!button.dataset.search.toLowerCase().includes(searchTerm.toLowerCase().trim());
 $('#catalogempty').hidden=!options.length||options.some(b=>!b.hidden);
}
function routeField(route){return `<label class="field"><span>Маршрут в демо</span>${routeSelect(route)}</label>`}
function showChoice(v){
 currentChoice=v;
 pop('add','Добавить приложение','После сохранения значок появится в Mini.',`<div class="filedesc">${img(v,42)}<div>${esc(v.path||'Шаблон. Файл программы можно указать позже.')}</div></div><form data-form="add">
 ${field('name','Название',v.name,'','maxlength="80"')}
 ${routeField(v.route||'system')}${formEnd('Добавить',s.step===2?'cancel':'library')}</form>`);
}
function webForm(item){
 focusApp=item?.id||'';
 pop(item?'reweb':'web',item?'Привязать сайт':'Веб-приложение','Откроется главная страница сайта по HTTPS с подтверждением.',`<form data-form="${item?'reweb':'web'}">
 ${item?'':field('name','Название','','Например, YouTube','maxlength="80"')}
 ${field('domain','Домен или ссылка',item?.web||'','youtube.com','maxlength="2048"','Путь после домена и параметры ссылки не сохраняются.')}
 ${item?'':routeField('system')}${formEnd(item?'Привязать':'Добавить',item?'cancel':'library')}</form>`);
}
function showEdit(id){
 const a=s.apps.find(v=>v.id===id);if(!a)return;
 focusApp=id;
 const idx=s.apps.indexOf(a);
 pop('edit','Настройки приложения','',`<div class="filedesc">${img(a,44)}<div>${esc(a.web||a.path||'Локальный файл не указан. Выберите программу на этом компьютере.')}</div></div>
 <div class="between">${btn('attach',a.path?'Сменить файл':'Выбрать .exe','FolderOpen','text',id)}${a.web||!a.path?btn('reweb','Привязать сайт','Globe','text',id):''}${a.path||a.web?btn('launch','Открыть','Play','text',id):''}</div>
 <form data-form="edit">${field('name','Название',a.name,'','maxlength="80"')}${routeField(a.route)}
 <label class="checkline"><input name="pinned" type="checkbox" ${a.pinned?'checked':''}>Показывать в Mini</label>
 <div class="between"><span>Позиция · ${idx+1} из ${s.apps.length}</span><div class="fill"></div>${idx?iconBtn('move','ArrowUp','Поднять на одну позицию',idx-1):''}${idx<s.apps.length-1?iconBtn('move','ArrowDown','Опустить на одну позицию',idx+1):''}</div>
 <div class="end">${btn('remove','Убрать','Trash2','text red',id)}<div class="fill"></div>${btn('cancel','Отмена','','ghost')}${btn('submit','Сохранить','','primary')}</div></form>`);
}
function serverForm(id){
 const t=s.servers.find(a=>a.id===id),ai=id==='ai';
 pop('server',t?'Настроить сервер':'Добавить сервер','Только для примера. Демо проверит формат данных без обращения к серверу.',`<form data-form="server" data-id="${id}">
 ${field('name','Название',t?.name||(ai?'Для AI':'Основной'),'','maxlength="80"','Используется в списках маршрутов.')}
 ${field('host','Имя сервера или IP',t?.host||(ai?'ai.example.org':'main.example.org'),'main.example.org','maxlength="253"','Указывается в панели управления VPS. Адрес войдёт в экспорт профиля.')}
 ${field('port','Порт SSH',t?.port||22,'22','type="number" min="1" max="65535"','Оставьте 22, если порт сервера не менялся.')}
 <div class="end">${t&&(!s.servers[1]||ai)?btn('mode','Убрать','Trash2','text red',ai?1:0):''}<div class="fill"></div>${btn('cancel','Отмена','','ghost')}${btn('submit','Сохранить','','primary')}</div></form>`);
}
function scenarios(){
 pop('scenarios','Сценарии демо','Посмотрите, как меняются Mini, виджет и диагностика.',`
 <form data-form="scenario"><label class="field"><span>Остаток лимита на 5 часов</span><select name="value">${[78,30,15,8].map((n,j)=>`<option value="${n}" ${s.limits[0]===n?'selected':''}>${n}% · ${['Обычный режим','Предупреждение','Низкий остаток','Почти исчерпан'][j]}</option>`).join('')}</select></label>
 <label class="field"><span>Пример задачи Codex</span><select name="task">${[['working','В работе'],['waiting','Нужно подтверждение'],['done','Завершена']].map(([v,x])=>`<option value="${v}" ${v===s.task?'selected':''}>${x}</option>`).join('')}</select></label>
 <label class="checkline"><input type="checkbox" name="widget" ${s.prefs.widget?'checked':''}>Показать виджет поверх окон</label>
 ${formEnd('Применить')}</form>
 ${s.servers.length?`<div class="rule"></div><h3>Имитировать обрыв</h3><div class="actions wrap">${s.servers.map(v=>btn('fault',v.name,'WifiOff','',v.id)).join('')}${s.fault?btn('restore','Восстановить','RefreshCw','text'):''}</div><p>При включённом автовосстановлении соединение вернётся через 15 секунд.</p>`:''}`);
}
async function launch(id){
 const a=s.apps.find(x=>x.id===id);if(!a)return;
 if(!a.path&&!a.web){
    if(role==='mini')return call('frame',{name:'show',page:'edit:'+id});
    return showEdit(id);
 }
 if(await call('launch',{id})){closeModal();toast('Открыто через Windows')}
}
async function commitMode(count,defaults=false){
 closeModal();await change('mode',{count,defaults});
}
async function click(k,v,target){
 const a=s.apps.find(a=>a.id===v);
 switch(k){
 case 'frame':return call('frame',{name:v});
 case 'go':return go(v);
 case 'theme':return change('pref',{key:'light',value:!s.prefs.light});
 case 'pref':return change('pref',{key:v,value:!s.prefs[v]});
 case 'step':
   closeModal();page='overview';filter='all';query='';return change('step',{step:Number(v)},'',true);
 case 'mode':{
   const count=Number(v);
   if(count===s.servers.length)return;
   if(count<s.servers.length){
    const removed=s.servers.slice(count).map(t=>t.name).join(', ');
    return confirmBox('Изменить схему?',`Серверы, которые будут убраны из демо — ${removed}. Их маршруты перейдут ${count?'на основной сервер':'к Windows'}.`,'mode-ok','Изменить',v);
   }
   return commitMode(count,s.step===1);
 }
 case 'mode-ok':return commitMode(Number(v));
 case 'library':
   if(role==='mini')return call('frame',{name:'show',page:'library'});
   library();break;
 case 'scan':return call('scan');
 case 'choose':{
   const chosen=await call('choose');
   if(chosen){
     const earlier=s.apps.find(a=>a.path&&a.path.toLowerCase()===chosen.path.toLowerCase());
     if(earlier){return showEdit(earlier.id)}
     showChoice(chosen);
   }
   break;
 }
 case 'attach':{
   const choice=await call('choose');if(!choice)return;
   currentChoice=choice;focusApp=v;
   confirmBox('Назначить файл?',choice.path+' · При запуске этого значка будет открываться выбранный файл.','attach-ok','Назначить',v);break;
 }
 case 'attach-ok':await change('attach',{id:v,choice:currentChoice.id},'Файл назначен');return showEdit(v);
 case 'app':case 'launch':return launch(v);
 case 'pin':return change('edit',{id:v,pinned:!a.pinned},a.pinned?'Значок скрыт из Mini':'Значок добавлен в Mini');
 case 'edit':return showEdit(v);
 case 'move':{
   const id=focusApp;
   const form=$('form[data-form=edit]');const name=form.name?.value||$('input[name=name]',form).value;
   const route=$('select',form).value;const pinned=$('[name=pinned]',form).checked;
   await change('move',{id,to:Number(v)});showEdit(id);
   $('input[name=name]',overlay).value=name;$('select',overlay).value=route;$('[name=pinned]',overlay).checked=pinned;return;
 }
 case 'remove':return confirmBox('Убрать из Companion?',`«${a.name}» исчезнет из демопрофиля. Файлы программы останутся на компьютере.`,'remove-ok','Убрать',v,true);
 case 'unpick':if(s.web[v]||v?.startsWith('custom-'))return confirmBox('Убрать из профиля?','Для повторного добавления понадобится заново выбрать файл или сайт.','remove-ok','Убрать',v,true);
 case 'remove-ok':await change('remove',{id:v},k==='remove-ok'?'Убрано из списка':'');return closeModal();
 case 'pick':{
   const item=s.catalog.find(x=>x.id===v);
   if(s.step===2&&!modal)return change('add',{id:v,name:item.name,route:item.route});
   return showChoice(item);
 }
 case 'web':return webForm();
 case 'reweb':return webForm(a);
 case 'filter':filter=v;render();break;
 case 'server':serverForm(v);break;
 case 'newsite':
   pop('site','Новое правило','Поддомены используют тот же маршрут, если для них нет отдельного правила.',`<form data-form="site">${field('domain','Адрес сайта','','example.org','maxlength="2048"','Для существующего домена маршрут будет обновлён.')}${routeField(s.servers[0]?.id||'system')}${formEnd('Сохранить')}</form>`);break;
 case 'unsite':return confirmBox('Убрать правило?',v,'unsite-ok','Убрать',v,true);
 case 'unsite-ok':await change('unsite',{domain:v},'Правило удалено');return closeModal();
 case 'toggle':return change('toggle',{id:v,value:v==='all'?!allOn():!active(v)});
 case 'test':{
   target.disabled=true;target.textContent='Проверка…';
   await new Promise(r=>setTimeout(r,500));await change('test',{},s.fault?'Обнаружен обрыв в демо':'Демопрофиль проверен');break;
 }
 case 'report':{
   const text=await call('report');pop('report','Отчёт о демо','Можно проверить текст перед копированием.',`<pre>${esc(text)}</pre><div class="end">${btn('cancel','Закрыть','','ghost')}${btn('copy','Копировать','Copy','primary')}</div>`);break;
 }
 case 'copy':await call('report',{copy:true});closeModal();toast('Отчёт скопирован');break;
 case 'errors':filter=filter==='errors'?'all':'errors';render();break;
 case 'clear':return confirmBox('Очистить журнал?','События этой демоверсии будут удалены.','clear-ok','Очистить','',true);
 case 'clear-ok':await change('clearLogs');closeModal();break;
 case 'scenarios':return scenarios();
 case 'fault':case 'restore':closeModal();await change(k,{id:v},k==='fault'?'Обрыв смоделирован':'Связь восстановлена');break;
 case 'reset':confirmBox('Начать заново?','Будет сброшен только профиль Companion Demo, включая добавленные ярлыки, серверы и правила.','reset-ok','Сбросить','',true);break;
 case 'reset-ok':closeModal();filter='all';query='';page='overview';await change('reset');break;
 case 'export':confirmBox('Сохранить профиль команды?','В файл войдут имена программ, адреса серверов, порты и правила сайтов. Проверьте их перед передачей. Пароли, пути к файлам и ссылки веб-ярлыков не включаются.','export-ok','Выбрать папку');break;
 case 'export-ok':if(await call('export')){closeModal();toast('Профиль сохранён')}break;
 case 'import':{
    const preview=await call('preview');if(!preview)return;
    pop('import','Импорт профиля',`Программ — ${preview.apps.length}. Правил сайтов — ${preview.sites.length}.`,`
    <div class="block">${preview.servers.map(t=>row('Server',t.name,t.host+' · '+t.port,'')).join('')||'<p>Без серверов</p>'}</div>
    <details><summary>Просмотреть все настройки ${i('ChevronDown',16)}</summary><pre>${esc(JSON.stringify(preview,null,2))}</pre></details>
    ${notice('Текущие серверы, программы и правила демо будут заменены. Файлы собственных программ и веб-ярлыки нужно привязать заново.','TriangleAlert','warn')}
    <div class="end">${btn('cancel','Отмена','','ghost')}${btn('import-ok','Применить','','primary')}</div>`);break;
 }
 case 'import-ok':await change('import',{},'Профиль импортирован');return closeModal();
 case 'cancel':return closeModal();
 case 'widget':return change('pref',{key:'widget',value:!s.prefs.widget});
 case 'prev':compactPage=Math.max(0,compactPage-1);render();break;
 case 'next':compactPage=(compactPage+1)%Number(v);render();break;
 case 'expand':case 'collapse':expanded=k==='expand';await call('frame',{name:'expand',value:expanded});render();break;
 }
}
async function submit(form){
 const d=Object.fromEntries(new FormData(form)),k=form.dataset.form;
 const before=s.step;
 switch(k){
 case 'inspect':{
   siteTest=d.value;const v=await call('inspect',d);
   $('#result').innerHTML=`<div class="between">${i('Globe',16)}<b>${esc(v.domain)}</b>${i('ArrowRight',16)}${routeTag(v.route)}<div class="fill"></div><small>${v.ok?'По правилам демо':'Маршрут недоступен'}</small></div>`;return;
 }
 case 'server':await change('server',{...d,id:form.dataset.id},'Сервер сохранён в демо');break;
 case 'site':query='';await change('site',d,'Правило сохранено');break;
 case 'add':query='';filter='all';await change('add',{...d,id:currentChoice.id},'Добавлено в Mini');break;
 case 'web':query='';filter='all';await change('web',d,'Веб-приложение добавлено');break;
 case 'reweb':await change('reweb',{domain:d.domain,id:focusApp},'Сайт назначен');break;
 case 'edit':await change('edit',{id:focusApp,...d,pinned:!!d.pinned},'Настройки сохранены');break;
 case 'scenario':
   await change('scenario',{value:+d.value,task:d.task},'Сценарий применён');
   if(!!d.widget!==s.prefs.widget)await change('pref',{key:'widget',value:!!d.widget});break;
 }
 closeModal();
 if((k==='web'||k==='add')&&before===4&&page!=='apps')go('apps');
}
let dragging='',pressTimer,pressed=false,startXY;
document.addEventListener('submit',e=>{
 e.preventDefault();const form=e.target;
 if(form.dataset.busy)return;
 form.dataset.busy='1';submit(form).catch(errorHint).finally(()=>delete form.dataset.busy);
});
document.addEventListener('input',e=>{
 const {name,value}=e.target;
 if(name==='search'){query=value;applyFilter()}
 if(name==='catalog'){searchTerm=value;filterCatalog()}
 if(name==='value'&&$('#result')){$('#result').textContent='';siteTest=value}
});
document.addEventListener('change',async e=>{
 const sel=e.target,d=sel.dataset.route;if(!d)return;
 try{if(d[0]==='#')await change('site',{domain:d.slice(1),route:sel.value},'Маршрут изменён');
 else await change('edit',{id:d,route:sel.value},'Маршрут сохранён в демо')}
 catch(err){render();errorHint(err)}
});
document.addEventListener('click',e=>{
 if(pressed){e.preventDefault();pressed=false;return}
 if(e.target.classList.contains('shade'))return closeModal();
 const el=e.target.closest('[data-do]');if(!el||el.dataset.do==='submit')return;
 e.preventDefault();
 if(el.dataset.lock)return;el.dataset.lock='1';
 click(el.dataset.do,el.dataset.v,el).catch(errorHint).finally(()=>delete el.dataset.lock);
});
function manage(id){if(role==='mini')return call('frame',{name:'show',page:'edit:'+id});showEdit(id)}
document.addEventListener('contextmenu',e=>{
 const row=e.target.closest('[data-app]');if(!row)return;
 e.preventDefault();manage(row.dataset.app);
});
document.addEventListener('pointerdown',e=>{
 clearTimeout(pressTimer);pressed=false;
 const t=e.target.closest('.tile[data-app]');if(!t||e.button!==0)return;
 startXY=[e.clientX,e.clientY];pressTimer=setTimeout(()=>{pressed=true;manage(t.dataset.app)},550);
});
document.addEventListener('pointermove',e=>{if(startXY&&Math.hypot(e.clientX-startXY[0],e.clientY-startXY[1])>8)clearTimeout(pressTimer)});
for(const event of ['pointerup','pointercancel','dragstart'])document.addEventListener(event,()=>clearTimeout(pressTimer));
document.addEventListener('dragstart',e=>{
 const row=e.target.closest('.app-row');if(!row)return;
 dragging=row.dataset.app;e.dataTransfer.effectAllowed='move';e.dataTransfer.setData('text/plain',dragging);row.classList.add('dragging');
});
document.addEventListener('dragover',e=>{
 if(!dragging)return;
 e.preventDefault();const row=e.target.closest('.app-row');$$('.over').forEach(x=>x.classList.remove('over'));if(row)row.classList.add('over');
});
document.addEventListener('drop',e=>{
 e.preventDefault();const row=e.target.closest('.app-row');
 if(row&&dragging)change('move',{id:dragging,to:s.apps.findIndex(x=>x.id===row.dataset.app)}).catch(errorHint);
});
document.addEventListener('dragend',()=>{dragging='';$$('.over,.dragging').forEach(x=>x.classList.remove('over','dragging'))});
document.addEventListener('keydown',e=>{
 if(e.key==='Escape'){
    if(modal)return closeModal();
    if(role==='mini')call('frame',{name:'close'});
    if(role==='widget')click('collapse');
 }
 if(modal&&e.key==='Tab'){
   const nodes=$$('.dialog button:not([disabled]),.dialog input,.dialog select,.dialog summary').filter(el=>el.offsetWidth);
   if((e.shiftKey&&document.activeElement===nodes[0])||(!e.shiftKey&&document.activeElement===nodes.at(-1))){
      e.preventDefault();(e.shiftKey?nodes.at(-1):nodes[0]).focus();
   }
 }
 if(e.ctrlKey&&!modal&&role==='main'&&s.step===4){
   if(e.code==='KeyN'){e.preventDefault();library()}
   if(e.code==='KeyM'){e.preventDefault();call('frame',{name:'mini'})}
 }
});
if(role==='widget'){
 let timeout;
 window.addEventListener('mouseenter',()=>{clearTimeout(timeout);if(!expanded)timeout=setTimeout(()=>click('expand'),260)});
 window.addEventListener('mouseleave',()=>{clearTimeout(timeout);if(expanded)timeout=setTimeout(()=>click('collapse'),750)});
}
window.demo.on('sync',sender=>{if(sender!==role)refresh().catch(errorHint)});
window.demo.on('device',()=>refresh().catch(errorHint));
window.demo.on('live',ids=>{
 if(!s)return;
 for(const a of s.apps)a.running=ids.includes(a.id);
 for(const el of $$('[data-app]')){
   const a=s.apps.find(t=>t.id===el.dataset.app);if(!a)continue;
   const dot=$('.dot',el);if(dot)dot.className='dot '+(a.route===s.fault?'bad':a.running?'ok':'');
   const text=$('.item-name small',el);if(text){text.textContent=statCaption(a);text.classList.toggle('green',a.running)}
 }
});
window.demo.on('page',async key=>{
 if(!s)await refresh();
 if(key==='library'){await go('apps');library()}
 else if(key.startsWith('edit:')){await go('apps');showEdit(key.slice(5))}
 else await go(key);
});
refresh().catch(errorHint);
