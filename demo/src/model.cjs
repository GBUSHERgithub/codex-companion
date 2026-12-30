'use strict';
const {randomUUID}=require('node:crypto');
const {normalizeSite,normalizeHost,parseProfile,serializeProfile}=require('./profile.cjs');
const defaults=[
  ['codex','Codex','ai'],['copilot','Microsoft Copilot','ai'],['vscode','VS Code','main'],['discord','Discord','main'],
  ['chatgpt','ChatGPT','ai'],['chrome','Chrome','system'],['edge','Microsoft Edge','system'],['firefox','Firefox','system'],
  ['telegram','Telegram','main'],['slack','Slack','system'],['zoom','Zoom','system'],['spotify','Spotify','main'],['notepad','Блокнот','system']
].map(([id,name,route])=>({id,name,route}));
const sampleServers=[{id:'main',name:'Основной',host:'main.example.org',port:22},{id:'ai',name:'Для AI',host:'ai.example.org',port:22}];
const sampleSites=[['youtube.com','main'],['chatgpt.com','ai'],['copilot.com','ai'],['copilot.cloud.microsoft','ai'],['copilot.microsoft.com','ai'],['discord.com','main'],['claude.ai','ai'],['gemini.google.com','ai']].map(([domain,route])=>({domain,route}));
const fail=msg=>{throw new Error(msg)};
function log(s,text,err=false) {
  s.logs.unshift({text,err,time:Date.now()});s.logs.length=Math.min(s.logs.length,100);
}
function fresh(){
 return {schema:1,step:0,servers:structuredClone(sampleServers),apps:defaults.slice(0,4).map(a=>({...a,pinned:true})),sites:structuredClone(sampleSites),online:{main:true,ai:true},fault:'',logs:[],prefs:{light:false,glass:true,animate:true,widget:false,top:true,sites:true,restoreMain:true,restoreAi:true,cisco:false,voice:false},limits:[78,42],task:'working',sources:{},web:{}};
}
const routeForApp=(s,route)=>s.servers.some(v=>v.id===route)?route:route==='ai'&&s.servers.length?'main':'system';
function routeCheck(s,id){if(!['system',...s.servers.map(v=>v.id)].includes(id))fail('Выбери доступное подключение.');return id}
function applyServers(s,servers){
 const previous=s.servers;
 s.servers=servers;
 for(const key of ['main','ai'])s.online[key]=!!servers.find(t=>t.id===key)&&(!previous.find(t=>t.id===key)||s.online[key]);
 if(!servers.find(t=>t.id===s.fault))s.fault='';
 for(const a of [...s.apps,...s.sites])a.route=routeForApp(s,a.route);
}
function check(s){
 parseProfile(serializeProfile(s));
 if(![0,1,2,3,4].includes(s.step)||!Array.isArray(s.logs)||s.schema!==1||!s.prefs||!s.online||!s.sources||!s.web)fail('Файл настроек демо повреждён.');
 for(const a of s.apps)if(typeof a.pinned!=='boolean')fail('Ошибка панели Mini.');
 if(!Array.isArray(s.limits)||s.limits.length!==2||!s.limits.every(n=>Number.isInteger(n)&&n>=0&&n<=100)||
    !['working','waiting','done'].includes(s.task)||!['','main','ai'].includes(s.fault)||
    !Object.keys(fresh().prefs).every(key=>typeof s.prefs[key]==='boolean')||
    !['main','ai'].every(k=>typeof s.online[k]==='boolean')||
    !s.logs.every(x=>typeof x.text==='string'&&typeof x.time==='number'))fail('Проверь настройки демо.');
 for(const [k,v] of Object.entries(s.web))if(!s.apps.some(a=>a.id===k)||normalizeSite(v)!==v)fail('Проверь веб-приложения.');
 for(const [k,v] of Object.entries(s.sources))if(!s.apps.some(a=>a.id===k)||typeof v?.path!=='string'||typeof v.id!=='string'||typeof v.icon!=='string')fail('Проверь локальные программы.');
 return s;
}
function action(s,k,d={}){
 const find=id=>s.apps.find(a=>a.id===id)||fail('Приложение не найдено.');
 switch(k){
 case 'step': s.step=d.step;break;
 case 'pref':
   if(!Object.hasOwn(s.prefs,d.key)||typeof d.value!=='boolean')fail('Неизвестный параметр.');
   s.prefs[d.key]=d.value;break;
 case 'mode': {
    if(![0,1,2].includes(d.count))fail('Проверь количество серверов.');
    const original=s.servers.length;
    applyServers(s,sampleServers.slice(0,d.count).map(a=>s.servers.find(t=>t.id===a.id)||{...a}));
    if(d.defaults || (!original&&d.count)){
       for(const a of s.apps){const v=defaults.find(t=>t.id===a.id);if(v)a.route=routeForApp(s,v.route)}
       for(const site of s.sites){const v=sampleSites.find(t=>t.domain===site.domain);if(v)site.route=routeForApp(s,v.route)}
    }
    log(s,'Изменена схема подключений');break;
 }
 case 'server':{
    const current=s.servers.find(t=>t.id===d.id);
    if(!current && (s.servers.length===2||d.id!==(s.servers.length?'ai':'main')))fail('Проверь назначение сервера.');
    const next={id:d.id,name:d.name.trim(),host:normalizeHost(d.host.trim()),port:Number(d.port)};
    if(current)Object.assign(current,next);else{s.servers.push(next);s.online[next.id]=true}
    log(s,'Сохранён сервер демонстрационного профиля');break;
 }
 case 'toggle':{
   const keys=d.id==='all'?s.servers.map(a=>a.id):[routeCheck(s,d.id)];
   if(typeof d.value!=='boolean'||keys.includes('system'))fail('Проверь подключение.');
   for(const id of keys){s.online[id]=d.value;if(id===s.fault)s.fault=''}
   log(s,d.value?'Подключение включено в демо':'Подключение выключено в демо');break;
 }
 case 'fault':
   if(!s.servers.some(v=>v.id===d.id))fail('Сначала добавь сервер.');
   s.fault=d.id;s.online[d.id]=true;log(s,'Смоделирован обрыв соединения',true);break;
 case 'restore':
   s.fault='';for(const v of s.servers)s.online[v.id]=true;
   log(s,'Демонстрационные подключения восстановлены');break;
 case 'test':log(s,s.fault?'Проверка обнаружила обрыв связи':'Проверка демопрофиля завершена',!!s.fault);break;
 case 'clearLogs':s.logs=[];break;
 case 'add':{
   if(s.apps.some(a=>a.id===d.id))fail('Уже в списке приложений.');
   s.apps.push({id:d.id,name:d.name.trim(),route:routeCheck(s,d.route),pinned:true});
   log(s,'Добавлено приложение');break;
 }
 case 'web': {
    const domain=normalizeSite(d.domain);
    if(Object.values(s.web).includes(domain))fail('Этот сайт уже добавлен в приложения.');
    const id='web-'+randomUUID();
    s.web[id]=domain;
    action(s,'add',{id,name:d.name||domain.split('.')[0],route:d.route});break;
 }
 case 'reweb': {
    const a=find(d.id);const domain=normalizeSite(d.domain);
    if(Object.entries(s.web).some(([id,val])=>val===domain&&id!==a.id))fail('Этот сайт уже добавлен.');
    s.web[a.id]=domain;delete s.sources[a.id];break;
 }
 case 'edit': {
    const item=find(d.id);
    if(d.name!==undefined)item.name=d.name.trim();
    if(d.route!==undefined)item.route=routeCheck(s,d.route);
    if(typeof d.pinned==='boolean')item.pinned=d.pinned;
    break;
 }
 case 'move':{
   const item=find(d.id);const pos=s.apps.indexOf(item);const to=Math.max(0,Math.min(s.apps.length-1,Number(d.to)));
   if(!Number.isInteger(to))fail('Проверь порядок.');
   s.apps.splice(pos,1);s.apps.splice(to,0,item);break;
 }
 case 'remove':
   find(d.id);s.apps=s.apps.filter(a=>a.id!==d.id);delete s.sources[d.id];delete s.web[d.id];log(s,'Приложение убрано из списка');break;
 case 'site':{
    const domain=normalizeSite(d.domain); const existing=s.sites.find(v=>v.domain===domain);
    if(existing)existing.route=routeCheck(s,d.route);else s.sites.unshift({domain,route:routeCheck(s,d.route)});
    log(s,'Сохранено правило сайта');break;
 }
 case 'unsite':s.sites=s.sites.filter(a=>a.domain!==d.domain);break;
 case 'scenario':
   if(!['working','waiting','done'].includes(d.task)||![78,30,15,8].includes(d.value))fail('Проверь сценарий.');
   s.task=d.task;s.limits=[d.value,d.value===78?42:Math.min(97,d.value+17)];break;
 default:fail('Неизвестное действие.');
 }
 return check(s);
}
function applyProfile(s,p) {
 const parsed=parseProfile(serializeProfile(p));
 s.servers=parsed.servers;s.sites=parsed.sites;s.apps=parsed.apps.map(a=>({...a,pinned:true}));
 s.web={};s.sources={};s.fault='';s.online={main:!!s.servers[0],ai:!!s.servers[1]};s.prefs.sites=true;
 log(s,'Импортирован профиль. Внешние программы не запускались.');
 return check(s);
}
module.exports={fresh,defaults,sampleServers,sampleSites,check,action,routeForApp,applyProfile,log};
