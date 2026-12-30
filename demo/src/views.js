'use strict';
function statCaption(a){return a.web?a.web:a.running?'Запущено':a.path?'На компьютере':'Нужен файл'}
function pins(){return s.apps.filter(a=>a.pinned)}
function chart(id){
 const connected=active(id),points=id==='ai'?[36,43,39,44,38,31,36,34,24,35,28,32,20,24,26,20,28,24,25,22,22,16,19,21,16,18,12,17]:[45,42,45,34,32,36,25,28,23,30,27,19,26,16,23,21,35,23,22,24,17,23,20,15,17,12,20,12];
 const p=points.map((n,ix)=>`${ix*12},${connected?n:48}`).join(' ');
 return `<svg class="spark" viewBox="0 0 324 60" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="area-${id}" x1="0" x2="0" y1="0" y2="1"><stop stop-color="currentColor" stop-opacity="0.24"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs><path d="M0,60 L${p} L324,60 Z" fill="url(#area-${id})" /><polyline points="${p}" stroke="currentColor" stroke-linejoin="round" fill="none" stroke-width="2"/></svg>`;
}
function serverCard(v,detail=false){
 const ok=active(v.id),broken=s.fault===v.id,count=s.apps.filter(a=>a.route===v.id).length;
 return `<article class="block vps ${v.id} ${broken?'broken':!ok?'paused':''}"><div class="between"><span class="symbol">${i(v.id==='main'?'Server':'Sparkles',20)}</span><div class="copy"><b>${esc(v.name)}</b><small>${detail?esc(v.host)+' · '+v.port:'Программы · '+count+'　Сайты · '+s.sites.filter(a=>a.route===v.id).length}</small></div>${toggle('toggle',v.id,ok,v.name)}</div>
 <div class="metrics"><span class="led ${ok?'live':broken?'broken':''}"><b></b>${ok?'Подключён':broken?'Обрыв':'Отключён'}</span><b>${ok?(v.id==='main'?42:68)+' мс':'—'}</b></div>
 ${chart(v.id)}
 ${detail?`<div class="between server-actions"><small>Программ · ${count}</small><div class="fill"></div>${btn('server','Изменить','Pencil','text',v.id)}</div>`:''}</article>`;
}
function overview(){
 const list=pins();
 return title('Обзор','Состояние демосерверов и быстрый запуск',btn('frame','Открыть Mini','PanelTop','plain','mini')+btn('library','Добавить','Plus','primary'))+
 (s.loadWarning?notice(s.loadWarning,'TriangleAlert','warn'):'')+
 (s.fault?`<div class="problem">${i('WifiOff')}Обрыв связи в демосценарии<div class="fill"></div>${btn('restore','Восстановить','RefreshCw','tiny')}</div>`:'')+
 (s.servers.length?`<div class="duo">${s.servers.map(v=>serverCard(v)).join('')}${s.servers.length===1?addServerCard():''}</div>`:emptypanel('Monitor','Режим без VPS','Запускайте программы через Windows или добавьте пример подключения.','server','Добавить сервер','main'))+
 section('На панели Mini',btn('go','Настроить','ArrowRight','text reverse','apps'))+
 `<div class="block quick">${list.slice(0,7).map(a=>`<div class="quickapp">${tile(a,40)}<small title="${esc(a.name)}">${esc(a.name==='Microsoft Copilot'?'Copilot':a.name)}</small></div>`).join('')}<div class="quickapp">${iconBtn(list.length>7?'go':'library',list.length>7?'Ellipsis':'Plus',list.length>7?'Все приложения':'Добавить программу',list.length>7?'apps':'','tile add')}<small>${list.length>7?'Все '+list.length:'Добавить'}</small></div></div>`+
 `<div class="duo lower"><div class="block inset"><div class="between"><h2>Лимиты Codex</h2>${iconBtn('scenarios','SlidersHorizontal','Сценарии')}</div><div class="gauges">${gauges()}</div></div>
 <div class="block inset"><div class="between"><h2>Маршруты сайтов</h2>${iconBtn('go','ArrowUpRight','Открыть правила','sites')}</div><div class="summary-sites"><b>${s.prefs.sites?s.sites.length:0}</b><div>Правил в демо<small>Приоритет у точного адреса</small></div></div></div></div>`;
}
function emptypanel(icon,h,p,k,label,v){return `<div class="block empty">${i(icon,30)}<h2>${esc(h)}</h2><p>${esc(p)}</p>${btn(k,label,'Plus','',v)}</div>`}
function search(placeholder,searchKey='search',val=''){return `<label class="search">${i('Search',16)}<input name="${searchKey}" aria-label="${esc(placeholder)}" placeholder="${esc(placeholder)}" value="${esc(val)}"></label>`}
function apps(){
 return title('Приложения','Назначайте маршруты и выбирайте, что появится в Mini.',btn('library','Добавить приложение','Plus','primary'))+
 `<div class="toolbar">${search('Найти приложение','search',query)}<div class="tabs">${[['all','Все',s.apps.length],['pinned','В Mini',pins().length],['local','На ПК',s.apps.filter(a=>a.path).length]].map(([id,text,n])=>`<button ${attr('filter',id)} class="${filter===id?'chosen':''}">${text} <small>${n}</small></button>`).join('')}</div></div>
 ${s.apps.length?`<div class="block app-list"><div class="grid-row head"><span></span><span>Приложение</span><span>Маршрут в демо</span><span>Mini</span><span></span></div>
 ${s.apps.map((a,num)=>`<div class="grid-row app-row" data-app="${a.id}" data-search="${esc(a.name)}" data-local="${!!a.path}" data-pinned="${a.pinned}" draggable="true">
 <span class="grip" title="Перетащите для изменения порядка">${i('GripVertical',17)}</span>
 <button ${attr('edit',a.id)} class="item-name">${img(a,34)}<span class="copy"><b>${esc(a.name)}</b><small class="${a.running?'green':''}">${esc(statCaption(a))}</small></span></button>
 ${routeSelect(a.route,a.id,a.name+' · маршрут')}${toggle('pin',a.id,a.pinned,'Показывать в Mini · '+a.name)}
 <div class="actions slim">${iconBtn('app',a.path||a.web?'Play':'FolderOpen',a.path||a.web?'Открыть через Windows':'Указать файл',a.id)}${iconBtn('edit','Ellipsis','Управление приложением',a.id)}</div></div>`).join('')}
 <p id="noapps" hidden>Нет совпадений. Попробуйте другой запрос.</p></div><div class="helper">${i('GripVertical',16)} Перетаскивайте строки, чтобы изменить порядок в Mini. Настройки доступны и по правому клику.</div>`:emptypanel('LayoutGrid','Ваша коллекция пока пуста','Выберите программу на компьютере или добавьте сайт.','library','Добавить приложение')}`;
}
function sites(){
 return title('Сайты','Проверьте маршрут по домену без открытия сайта.',btn('newsite','Добавить сайт','Plus','primary'))+
 `<div class="block inspect"><div class="between"><h2>Проверка маршрута</h2><div class="fill"></div><small>Правила включены</small>${toggle('pref','sites',s.prefs.sites,'Правила сайтов')}</div>
 <form data-form="inspect"><input aria-label="Адрес для проверки" required name="value" placeholder="Введите ссылку или домен" value="${esc(siteTest)}">${btn('submit','Проверить','Route','')}</form>
 <div id="result"></div></div>`+
 section('Правила · '+s.sites.length,search('Поиск по домену','search',query))+
 `<div class="block site-list">${s.sites.map(t=>`<div class="site" data-search="${esc(t.domain)}"><span class="symbol">${i('Globe',17)}</span><div class="copy"><b>${esc(t.domain)}</b></div>${routeSelect(t.route,'#'+t.domain,t.domain)}${iconBtn('unsite','Trash2','Удалить правило',t.domain,'erase')}</div>`).join('')}<p id="noapps" hidden>Подходящих правил нет.</p></div>`+
 `<div class="helper">${i('Info',16)} Правило распространяется на поддомены. Более точное совпадение имеет приоритет.</div>`;
}
function addServerCard(){return `<button class="blankcard" ${attr('server','ai')}>${i('Plus',25)}<b>Второй сервер</b><small>Отдельный маршрут для AI</small></button>`}
function servers(){
 return title('Подключения','Профили серверов и дополнения для команды.',btn('import','Импорт','FileUp')+btn('export','Экспорт','FileDown'))+
 (s.servers.length?`<div class="duo">${s.servers.map(v=>serverCard(v,true)).join('')}${s.servers.length===1?addServerCard():''}</div>`:emptypanel('Server','Без серверов','Создайте первый сервер в демонстрационной среде.','server','Добавить сервер','main'))+
 `<div class="helper">${i('FlaskConical',16)} Задержки и графики иллюстративные. Демо не устанавливает соединения.</div>`+
 section('Восстановление связи',btn('scenarios','Сценарии','SlidersHorizontal','text'))+
 (s.servers.length?`<div class="block">${s.servers.map(v=>row('RefreshCw',v.name,'Восстановить через 15 секунд после имитации обрыва',pref(v.id==='ai'?'restoreAi':'restoreMain',v.name))).join('')}</div>`:'<p>Добавьте хотя бы один сервер.</p>')+
 section('Дополнения')+`<div class="block">${row('ShieldCheck','Cisco VPN','Смоделировать доступ к корпоративным ресурсам',pref('cisco','Cisco'))}${row('Headphones','Голос Discord','Сценарий звонка без установки службы Windows',pref('voice','Голос Discord'))}</div>`;
}
function pref(key,label){return toggle('pref',key,s.prefs[key],label)}
function health(){
 const logs=filter==='errors'?s.logs.filter(v=>v.err):s.logs;
 return title('Диагностика','Проверка демопрофиля и журнал этой копии.',btn('report','Отчёт','FileText')+btn('test','Проверить','RefreshCw','primary'))+
 `<div class="block diagnostics">${s.servers.map(v=>row(v.id==='ai'?'Sparkles':'Server',v.name,active(v.id)?'Пример подключения активен':s.fault===v.id?'Имитация обрыва связи':'Отключён вручную',active(v.id)?i('CircleCheck',20,'green'):btn('toggle','Подключить','Power','tiny',v.id))).join('')}
 ${row('Globe','Правила сайтов',s.prefs.sites?s.sites.length+' правил в профиле':'Применение приостановлено',iconBtn('go','ArrowUpRight','Открыть','sites'))}
 ${row('AppWindow','Программы на ПК',s.scanBusy?'Поиск…':s.issue||s.catalog.filter(v=>v.path).length+' обнаружено, '+s.apps.filter(v=>v.running).length+' из добавленных открыто',iconBtn('scan','RefreshCw','Повторить поиск'))}
 ${s.prefs.cisco?row('ShieldCheck','Cisco VPN','Пример корпоративной сети активен',i('Check',20,'green')):''}
 ${s.prefs.voice?row('Headphones','Discord','Демо звонка активно',i('Check',20,'green')):''}</div>
 ${section('Журнал событий',btn('errors',filter==='errors'?'Все события':'Только ошибки','Filter','text')+iconBtn('clear','Trash2','Очистить журнал демо'))}
 <div class="block log">${logs.length?logs.map(v=>`<div class="event">${i(v.err?'CircleAlert':'CircleCheck',16,v.err?'red':'green')}<span>${esc(v.text)}</span><small>${new Date(v.time).toLocaleTimeString('ru-RU')}</small></div>`).join(''):'<p>Событий пока нет.</p>'}</div>`;
}
function prefs(){
 return title('Настройки','Только для этой копии Companion.',btn('step','Мастер настройки','WandSparkles','',1))+
 section('Оформление')+`<div class="block">${row('Sun','Светлая тема','Переключить цветовую схему всех окон',pref('light','Светлая тема'))}
 ${row('Blend','Матовое стекло','Полупрозрачный фон Mini и виджета',pref('glass','Стекло'))}
 ${row('Waves','Плавные переходы','Анимация панелей и уведомлений',pref('animate','Анимация'))}</div>`+
 section('Компактный режим',btn('frame','Открыть Mini','PanelTop','text','mini'))+`<div class="block">${row('Pin','Mini поверх окон','Держать компактную панель на виду',pref('top','Поверх окон'))}
 ${row('PanelRight','Виджет Codex','Пример задач и лимитов слева на экране',pref('widget','Виджет'))}
 ${row('SlidersHorizontal','Сценарии','Лимиты 30% и 15%, ожидание подтверждения и обрыв',iconBtn('scenarios','ChevronRight','Проверить сценарии'))}</div>`+
 section('Профиль')+`<div class="block">${row('FileUp','Перенос настроек','Только профиль демонстрационной версии',btn('import','Импорт','FileUp','tiny')+btn('export','Экспорт','FileDown','tiny'))}
 ${row('RotateCcw','Начать заново','Удалить настройки демо и открыть мастер',btn('reset','Сбросить','','danger tiny'))}</div>`;
}
function about(){
 return title('Помощь','Companion Demo для Windows x64')+`<div class="block about-hero">${img('icon',64)}<div><h2>Companion <em>DEMO</em></h2><p>Версия ${esc(s.version)} · локальная сборка</p></div><div class="fill"></div>${btn('step','Пройти настройку','WandSparkles','',0)}</div>`+
 section('Коротко о главном')+`<div class="block faq">${[
 ['Как добавить программу?','В разделе «Приложения» нажмите «Добавить приложение». Выберите найденную программу или файл .exe на локальном диске. Назначьте маршрут для примера. Шаблон без программы можно привязать к файлу позднее.'],
 ['Как работает запуск?','Нажмите значок в Mini. Перед настоящим запуском Windows появится подтверждение с путём к файлу или адресом сайта. Демо не передаёт параметры прокси и не закрывает программы. Зелёная точка означает, что процесс найден на компьютере.'],
 ['Что можно проверить в демо?','Настройка, добавление, поиск и запуск приложений, файлы профилей и отдельные окна работают локально. VPS, качество связи, сбои, Cisco, звонки и данные Codex смоделированы. Демо не запрашивает пароль, не ставит службы и не меняет сеть.'],
 ['Как передать настройки?','В «Подключениях» выберите «Экспорт». Проверьте названия, адреса и домены перед передачей. Получатель импортирует файл в своей демоверсии. Локальные файлы и веб-ярлыки нужно будет привязать заново.'],
 ['Как вернуть первоначальный вид?','Откройте «Настройки» и выберите «Сбросить». Это действие затрагивает только профиль демо.'],
 ['Как обновить демо?','Закройте Companion Demo и запустите новый демоустановщик поверх этой версии. Демо не загружает обновления из интернета. Существующая Mini продолжит работать отдельно.']
 ].map(([a,b])=>`<details><summary>${a}${i('ChevronDown',16)}</summary><p>${b}</p></details>`).join('')}</div>`+section('Короткие команды')+`<div class="block">${row('Keyboard','Ctrl + N','Добавить приложение',btn('library','Добавить','Plus','text'))}${row('Keyboard','Ctrl + M','Показать Mini',btn('frame','Открыть','PanelTop','text','mini'))}</div>`;
}
const views={overview,apps,sites,servers,health,prefs,about};
