'use strict';

// Data-only tests. No Electron process, files, Windows processes or network.
const test = require('node:test');
const assert = require('node:assert/strict');
const {fresh, defaults, sampleServers, sampleSites, check, action, routeForApp, applyProfile, log} = require('../src/model.cjs');
const {routeFor, parseProfile, serializeProfile} = require('../src/profile.cjs');

const ids = s => s.apps.map(row => row.id);
const app = (s,id) => s.apps.find(row => row.id === id);
const clone = s => JSON.parse(JSON.stringify(s));
const custom = {id:'custom-8b7c82ad-4bd8-4b1d-998e-6c7657cb6be4',name:'   Редактор  ',route:'ai'};
const draft = (s,key,data) => action(structuredClone(s),key,data);

test('Новые профили, исходный каталог и демонстрационные данные независимы', () => {
  const first = fresh(), second = fresh();
  assert.deepEqual(first,second);
  assert.equal(first.schema,1);
  assert.equal(first.step,0);
  assert.deepEqual(first.servers,sampleServers);
  assert.deepEqual(first.sites,sampleSites);
  assert.ok(first.apps.every(x=>x.pinned));
  assert.equal(app(first,'copilot').route,'ai');
  assert.equal(app(first,'discord').route,'main');
  first.servers[0].name='Новое имя';
  first.apps[0].route='system';
  first.sites[0].route='system';
  first.prefs.light=true;
  first.online.ai=false;
  log(first,'Проверка');
  assert.deepEqual(second,fresh());
  assert.equal(defaults.find(x=>x.id===first.apps[0].id).route,'ai');
  assert.deepEqual(second.servers,sampleServers);
  assert.deepEqual(second.sites,sampleSites);
  assert.deepEqual(check(clone(second)),second);
});

test('Приложение добавляется с маршрутом, переименовывается, скрывается и возвращается в Mini', () => {
  const s=fresh();
  s.sources[custom.id]={id:custom.id,path:'C:\\Demo\\Sample.exe',icon:'test-icon'};
  action(s,'add',custom);
  assert.deepEqual(app(s,custom.id),{...custom,name:'Редактор',pinned:true});
  assert.throws(()=>draft(s,'add',custom),/списке/);
  action(s,'edit',{id:custom.id,name:'  Редактор 2 ',route:'main',pinned:false});
  assert.deepEqual(app(s,custom.id),{id:custom.id,name:'Редактор 2',route:'main',pinned:false});
  assert.ok(!s.apps.filter(x=>x.pinned).some(x=>x.id===custom.id));
  assert.equal(s.sources[custom.id].icon,'test-icon');
  assert.deepEqual(check(clone(s)),s);
  action(s,'edit',{id:custom.id,pinned:true});
  assert.equal(app(s,custom.id).route,'main');
  assert.equal(app(s,custom.id).pinned,true);
  action(s,'remove',{id:custom.id});
  assert.equal(app(s,custom.id),undefined);
  assert.equal(Object.hasOwn(s.sources,custom.id),false);
  assert.throws(()=>draft(s,'remove',{id:custom.id}),/найдено/);
  assert.throws(()=>draft(s,'edit',{id:custom.id,pinned:true}),/найдено/);
  action(s,'add',custom);
  assert.ok(app(s,custom.id));
  assert.equal(Object.hasOwn(s.sources,custom.id),false);
});

test('Перемещение меняет только порядок и сохраняет скрытые элементы, привязки и маршруты', () => {
  const s=fresh(), initial=ids(s);
  action(s,'edit',{id:initial[1],pinned:false});
  action(s,'add',custom);
  const original=app(s,custom.id);
  action(s,'move',{id:custom.id,to:1});
  assert.deepEqual(ids(s),[initial[0],custom.id,...initial.slice(1)]);
  assert.equal(app(s,initial[1]).pinned,false);
  action(s,'move',{id:custom.id,to:-20});
  assert.deepEqual(ids(s),[custom.id,...initial]);
  action(s,'move',{id:custom.id,to:999});
  assert.deepEqual(ids(s),[...initial,custom.id]);
  assert.deepEqual(app(s,custom.id),original);
  assert.throws(()=>draft(s,'move',{id:custom.id,to:1.5}),/порядок/);
  assert.throws(()=>draft(s,'move',{id:'missing',to:0}),/найдено/);
});

test('Ярлык сайта хранит только домен, выявляет повтор и очищает привязку при удалении', () => {
  const s=fresh();
  action(s,'web',{domain:'https://Docs.Example.org/path?q=hidden',name:'Справка',route:'system'});
  const item=s.apps.at(-1);
  assert.match(item.id,/^web-/);
  assert.equal(item.name,'Справка');
  assert.equal(item.pinned,true);
  assert.equal(s.web[item.id],'docs.example.org');
  assert.doesNotMatch(JSON.stringify(s),/q=hidden/);
  assert.throws(()=>draft(s,'web',{domain:'docs.example.org',route:'main'}),/уже/);
  assert.throws(()=>draft(s,'web',{domain:'localhost',route:'main'}));
  action(s,'remove',{id:item.id});
  assert.equal(Object.hasOwn(s.web,item.id),false);
  action(s,'web',{domain:'docs.example.org',route:'ai'});
  assert.equal(s.apps.at(-1).name,'docs');
  assert.notEqual(s.apps.at(-1).id,item.id);
});

test('Точное правило сайта приоритетнее родительского, после удаления действует родитель', () => {
  const s=fresh();
  const route = value => routeFor(value,s.sites);
  assert.equal(route('copilot.cloud.microsoft'),'ai');
  assert.equal(route('m365.cloud.microsoft'),'system');
  assert.equal(route('youtube.com'),'main');
  action(s,'site',{domain:'EXAMPLE.org',route:'main'});
  action(s,'site',{domain:'https://Work.example.org/private',route:'system'});
  action(s,'site',{domain:'chat.work.example.org',route:'ai'});
  assert.equal(route('https://chat.work.example.org?x=1'),'ai');
  assert.equal(route('upload.chat.work.example.org'),'ai');
  assert.equal(route('support.work.example.org'),'system');
  assert.equal(route('www.example.org'),'main');
  assert.equal(route('notexample.org'),'system');
  const size=s.sites.length;
  action(s,'site',{domain:'CHAT.WORK.example.org.',route:'main'});
  assert.equal(s.sites.length,size);
  assert.equal(route('chat.work.example.org'),'main');
  action(s,'unsite',{domain:'chat.work.example.org'});
  assert.equal(route('chat.work.example.org'),'system');
  action(s,'unsite',{domain:'work.example.org'});
  assert.equal(route('chat.work.example.org'),'main');
  assert.throws(()=>draft(s,'site',{domain:'server.local',route:'main'}));
  assert.throws(()=>draft(s,'site',{domain:'example.org',route:'other'}));
});

test('Два, один и ноль VPS. Маршруты перестраиваются без ссылок на отсутствующий сервер', () => {
  const s=fresh();
  action(s,'add',custom);
  action(s,'site',{domain:'demo.example.org',route:'ai'});
  action(s,'mode',{count:1});
  assert.deepEqual(s.servers.map(x=>x.id),['main']);
  assert.equal(routeForApp(s,'ai'),'main');
  assert.equal(app(s,'copilot').route,'main');
  assert.equal(app(s,custom.id).route,'main');
  assert.equal(routeFor('demo.example.org',s.sites),'main');
  assert.equal(s.online.ai,false);
  assert.throws(()=>draft(s,'edit',{id:'copilot',route:'ai'}),/доступное/);
  assert.throws(()=>draft(s,'site',{domain:'example.org',route:'ai'}),/доступное/);
  action(s,'mode',{count:0});
  assert.equal(s.servers.length,0);
  assert.deepEqual(s.online,{main:false,ai:false});
  assert.equal(routeForApp(s,'ai'),'system');
  assert.ok([...s.sites,...s.apps].every(x=>x.route==='system'));
  assert.throws(()=>draft(s,'fault',{id:'main'}));
  action(s,'mode',{count:2,defaults:true});
  assert.deepEqual(s.online,{main:true,ai:true});
  assert.equal(app(s,'copilot').route,'ai');
  assert.equal(app(s,'discord').route,'main');
  assert.equal(app(s,custom.id).route,'system');
  assert.equal(routeFor('demo.example.org',s.sites),'system');
  assert.equal(routeFor('chatgpt.com',s.sites),'ai');
  assert.throws(()=>draft(s,'mode',{count:3}));
});

test('Серверы добавляются по ролям, адрес и порт проверяются, редактирование не дублирует запись', () => {
  const s=fresh();
  action(s,'mode',{count:0});
  const first={id:'main',name:' Основной 1 ',host:' Server.Example.org. ',port:'2200'};
  assert.throws(()=>draft(s,'server',{...first,id:'ai'}));
  action(s,'server',first);
  assert.deepEqual(s.servers,[{id:'main',name:'Основной 1',host:'server.example.org',port:2200}]);
  action(s,'server',{...first,port:22});
  assert.equal(s.servers.length,1);
  assert.equal(s.servers[0].port,22);
  action(s,'server',{id:'ai',name:'AI',host:'ai.example.org',port:2222});
  assert.equal(s.servers.length,2);
  assert.deepEqual(s.online,{main:true,ai:true});
  for (const bad of [{port:0},{port:'many'},{host:'ssh://server.example.org'},{name:''},{id:'third'}]) {
    assert.throws(()=>draft(s,'server',{...first,...bad}));
  }
  assert.equal(s.servers[0].port,22);
});

test('Независимые переключатели и обрыв, восстановление, очистка и ограничение журнала', () => {
  const s=fresh();
  action(s,'toggle',{id:'main',value:false});
  assert.deepEqual(s.online,{main:false,ai:true});
  action(s,'fault',{id:'ai'});
  assert.equal(s.fault,'ai');
  action(s,'test');
  assert.equal(s.logs[0].err,true);
  action(s,'toggle',{id:'main',value:true});
  assert.equal(s.fault,'ai');
  action(s,'toggle',{id:'all',value:false});
  assert.equal(s.fault,'');
  assert.deepEqual(s.online,{main:false,ai:false});
  action(s,'restore');
  assert.deepEqual(s.online,{main:true,ai:true});
  action(s,'fault',{id:'ai'});
  action(s,'mode',{count:1});
  assert.equal(s.fault,'');
  action(s,'test');
  assert.equal(s.logs[0].err,false);
  assert.throws(()=>draft(s,'toggle',{id:'system',value:false}));
  assert.throws(()=>draft(s,'toggle',{id:'main',value:1}));
  for(let i=0;i<105;i++)log(s,'Событие '+i);
  assert.equal(s.logs.length,100);
  assert.equal(s.logs[0].text,'Событие 104');
  assert.equal(s.logs[99].text,'Событие 5');
  action(s,'clearLogs');
  assert.deepEqual(s.logs,[]);
});

test('Импорт заменяет назначения, очищает локальные файлы и сбои, сохраняет оформление', () => {
  const receiver=fresh();
  action(receiver,'fault',{id:'ai'});
  action(receiver,'pref',{key:'light',value:true});
  action(receiver,'web',{domain:'old.example.org',route:'system'});
  receiver.sources[custom.id]={id:custom.id,path:'C:\\Old\\Sample.exe',icon:''};
  const sender = fresh();
  action(sender,'mode',{count:1});
  action(sender,'add',{...custom,route:'main'});
  sender.sources[custom.id]={id:custom.id,path:'C:\\New\\Sample.exe',icon:''};
  action(sender,'edit',{id:custom.id,pinned:false});
  action(sender,'site',{domain:'sample.example.org',route:'main'});
  const text=serializeProfile(sender);
  assert.doesNotMatch(text,/\.exe|pinned|sources|online|logs|prefs/);
  const received=parseProfile(text);
  applyProfile(receiver,received);
  assert.deepEqual(receiver.sources,{});
  assert.deepEqual(receiver.web,{});
  assert.equal(receiver.fault,'');
  assert.deepEqual(receiver.online,{main:true,ai:false});
  assert.equal(receiver.prefs.light,true);
  assert.equal(receiver.prefs.sites,true);
  assert.equal(app(receiver,custom.id).pinned,true);
  assert.deepEqual(ids(receiver),ids(sender));
  assert.equal(routeFor('sample.example.org',receiver.sites),'main');
  assert.deepEqual(parseProfile(serializeProfile(receiver)),received);
  received.servers[0].host='other.example.org';
  assert.notEqual(receiver.servers[0].host,received.servers[0].host);
  const before=clone(receiver);
  assert.throws(()=>applyProfile(receiver,{servers:[],apps:[custom],sites:[]}));
  assert.deepEqual(receiver,before);
  applyProfile(receiver,{servers:[],apps:[],sites:[]});
  assert.deepEqual(receiver.online,{main:false,ai:false});
  assert.deepEqual(ids(receiver),[]);
});

test('Шаги мастера, параметры и состояния виджета переживают сериализацию', () => {
  const s=fresh();
  for(let step=0;step<=4;step++)action(s,'step',{step});
  action(s,'pref',{key:'widget',value:true});
  action(s,'pref',{key:'animate',value:false});
  assert.equal(s.step,4);
  assert.equal(s.prefs.widget,true);
  assert.equal(s.prefs.animate,false);
  for(const [task,value] of [['working',78],['waiting',30],['done',15],['working',8]]) {
    action(s,'scenario',{task,value});
    assert.equal(s.task,task);
    assert.equal(s.limits[0],value);
    assert.deepEqual(check(clone(s)),s);
  }
  assert.throws(()=>draft(s,'step',{step:7}));
  assert.throws(()=>draft(s,'pref',{key:'widget',value:'yes'}));
  assert.throws(()=>draft(s,'pref',{key:'__proto__',value:true}));
  assert.throws(()=>draft(s,'scenario',{task:'invalid',value:78}));
  assert.throws(()=>draft(s,'scenario',{task:'done',value:-1}));
  assert.throws(()=>draft(s,'unknown'));
  for (const invalid of [{schema:2},{logs:null},{sources:null},{prefs:null},{online:null},{web:null},{step:9}]) {
    assert.throws(()=>check({...s,...invalid}));
  }
  const corrupt=clone(s);
  corrupt.apps[0].pinned='true';
  assert.throws(()=>check(corrupt));
});
