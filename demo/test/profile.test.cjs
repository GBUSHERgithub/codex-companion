'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeHost, normalizeSite, routeFor, parseProfile, serializeProfile } = require('../src/profile.cjs');

const example = () => ({
  format:'companion-demo',
  version:1,
  servers:[
    {id:'main',name:'Основной',host:'main.example.org',port:22},
    {id:'ai',name:'Для AI',host:'ai.example.org',port:2222}
  ],
  apps:[
    {id:'copilot',name:'Microsoft Copilot',route:'ai'},
    {id:'custom-53bfbb81-c230-427f-a23b-92eaa04be530',name:'Моя программа',route:'system'}
  ],
  sites:[
    {domain:'example.org',route:'main'},
    {domain:'work.example.org',route:'system'},
    {domain:'chat.work.example.org',route:'ai'},
    {domain:'copilot.cloud.microsoft',route:'ai'}
  ]
});

test('В адресе сервера отделены имя, порт и учётные данные', () => {
  assert.equal(normalizeHost('  Ai.Example.Org. '),'ai.example.org');
  assert.equal(normalizeHost('203.0.113.42'),'203.0.113.42');
  assert.equal(normalizeHost('[2001:db8::1]'),'2001:db8::1');
  assert.equal(normalizeHost('2001:db8:0:0:0:0:0:1'),'2001:db8::1');
  assert.equal(normalizeHost('пример.рф'),'xn--e1afmkfd.xn--p1ai');
  for (const input of ['','not a host','single','root@main.example.org','ssh://main.example.org','main.example.org:22',
    'sub_name.example.org','server.example.org/path','192.168.1','0177.1','999.0.0.1','[::1]:22',
    'host..example.org','foo.locAl','::1%eth0','foo.org\n','a'.repeat(64)+'.org',{},null,15]) {
    assert.throws(() => normalizeHost(input),/IP-адрес/);
  }
});

test('Для сайта остаётся только домен, без адресов сети и локальных имён', () => {
  assert.equal(normalizeSite(' https://CHAT.example.ORG.:443/conversation?token=private#text '),'chat.example.org');
  assert.equal(normalizeSite('HTTP://пример.рф/поиск'),'xn--e1afmkfd.xn--p1ai');
  assert.equal(normalizeSite('copilot.cloud.microsoft/chat'),'copilot.cloud.microsoft');
  for (const input of ['','localhost','support','support.localhost','intranet.local','office.lan','office.internal',
    'foo.home.arpa','corp.private','user@somewhere.org','https://@somewhere.org','https://a:b@somewhere.org',
    '1.2.3.4','127.1','0177.0.0.1','0x7f000001','[::1]','172.16.0.1','192.168.0.1','10.1.2.3',
    'https://[fc00::1]','file:///example.org','ftp://example.org','javascript:alert(1)','//example.org',
    'example.org:99999','http:///example.org','bad.example.org\\text','*.org','%61.com','foo.example.org\u200B',
    'foo..org','www.-bad.com','one.com\nanother.com',null,false,{}]) {
    assert.throws(() => normalizeSite(input),/Укажи публичное имя/);
  }
});

test('Проверка маршрута учитывает границу домена, наиболее точное правило и явный выбор Windows', () => {
  const { sites } = example();
  for (const rules of [sites, sites.slice().reverse()]) {
    assert.equal(routeFor('http://example.org',rules),'main');
    assert.equal(routeFor('work.example.org',rules),'system');
    assert.equal(routeFor('sub.work.example.org',rules),'system');
    assert.equal(routeFor('sub.chat.WORK.example.org:8080/path',rules),'ai');
    assert.equal(routeFor('notexample.org',rules),'system');
    assert.equal(routeFor('example.org.net',rules),'system');
    assert.equal(routeFor('copilot.cloud.microsoft',rules),'ai');
  }
  assert.throws(() => routeFor('localhost',sites));
  assert.throws(() => routeFor('example.org',[{domain:'example.org',route:'unknown'}]));
});

test('Экспорт ограничен списком разрешённых полей и не изменяет рабочие записи', () => {
  const source = example();
  source.secret='not-for-export';
  Object.assign(source.servers[0],{password:'hidden',username:'root',hostKey:'secret',enabled:true});
  Object.assign(source.apps[0],{path:'C:\\Private\\program.exe',icon:'data:image/png;base64,none',running:true});
  Object.assign(source.sites[0],{domain:'https://Example.org/path?token=hidden',log:'hidden'});
  const json = serializeProfile(source);
  assert.doesNotMatch(json,/secret|root|hidden|\.exe|image|running|enabled|https?:|token|not-for-export/);
  assert.deepEqual(parseProfile('\uFEFF'+json),example());
  assert.equal(source.servers[0].password,'hidden');
  assert.equal(source.apps[0].running,true);
  assert.match(source.sites[0].domain,/token/);
});

test('Профили без серверов и с одним сервером сохраняются только с доступными маршрутами', () => {
  const bare = {servers:[],apps:[],sites:[]};
  assert.deepEqual(parseProfile(serializeProfile(bare)),{format:'companion-demo',version:1,...bare});
  bare.apps.push({id:'vscode',name:'VS Code',route:'system'});
  assert.doesNotThrow(()=>serializeProfile(bare));
  bare.apps[0].route = 'main';
  assert.throws(()=>serializeProfile(bare),/маршрут/);
  bare.servers.push(example().servers[0]);
  assert.doesNotThrow(()=>serializeProfile(bare));
  bare.sites.push({domain:'example.org',route:'ai'});
  assert.throws(()=>serializeProfile(bare),/маршрут/);
  const data = example();
  data.servers.reverse();
  assert.deepEqual(parseProfile(serializeProfile(data)),example());
});

test('Неоднозначные, повторяющиеся и неизвестные поля отклоняются при импорте', () => {
  const json = JSON.stringify(example());
  for (const extra of [
    '"format":"other",','"__proto__":{"test":true},','"constructor":{},','"unknown":"x",','"\\u0076ersion":2,'
  ]) assert.throws(() => parseProfile('{' + extra + json.slice(1)));
  assert.throws(() => parseProfile(json.replace('"id":"main"','"id":"ai","id":"main"')),/повторяется/);
  for (const patch of [
    data=>{data.apps[0].path='app.exe';}, data=>{data.servers[0].password='hidden';},
    data=>{data.sites[0].domain='https://example.org/private';}, data=>{data.apps[0].args=['hidden'];},
    data=>{data.version=2;},data=>{delete data.format;},data=>{delete data.sites;},data=>{data.servers=null;},
    data=>{data.sites.push({domain:'EXAMPLE.ORG.',route:'ai'});},data=>{data.servers[1].id='main';},
    data=>{data.apps.push({...data.apps[0]});},data=>{data.servers.shift();},data=>{data.apps[0].id='__proto__';},
    data=>{data.apps[0].id='constructor';},data=>{data.apps[0].name='C:\\Personal\\App.exe';},
    data=>{data.apps[0].name='\u202Eexe';},data=>{data.apps[0].name='https://example.org/user';},
    data=>{data.servers[0].port='22';},data=>{data.servers[0].port=0;},data=>{data.servers[0].port=65536;},
    data=>{data.servers[0].port=22.5;},data=>{data.apps[0].route='other';},data=>{data.sites[0].route=null;}
  ]) {
    const data = example();
    patch(data);
    assert.throws(()=>parseProfile(JSON.stringify(data)),patch.toString());
  }
});

test('Ограничены размер UTF-8, вложенность и число элементов профиля', () => {
  for (const text of ['','bad json','null','[]','{"data":[[[[]]]]}',null,Buffer.alloc(2)]) assert.throws(()=>parseProfile(text));
  assert.throws(()=>parseProfile('я'.repeat(65537)),/128/);
  assert.throws(()=>serializeProfile({...example(),apps:Array(129).fill({})}),/128/);
  assert.throws(()=>serializeProfile({...example(),sites:Array(257).fill({})}),/256/);
  assert.throws(()=>serializeProfile({...example(),servers:Array(3).fill({})}),/двух/);
  const data = example();
  data.apps[0].name='Demo "A" {app} [x]';
  assert.deepEqual(parseProfile(serializeProfile(data)),data);
});
