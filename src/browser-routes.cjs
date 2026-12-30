'use strict';
const {workDomain}=require('./network-policy.cjs');
const fs=require('node:fs');
const path=require('node:path');
const net=require('node:net');
const {spawn}=require('node:child_process');
const {normalizeLocalProxy}=require('./local-proxy.cjs');
const SERVICE_GROUPS=Object.freeze([
 {id:'ai',label:'ChatGPT / Claude / Gemini / Perplexity',domains:['chatgpt.com','openai.com','oaistatic.com','oaiusercontent.com','claude.ai','anthropic.com','claudeusercontent.com','gemini.google.com','aistudio.google.com','generativelanguage.googleapis.com','perplexity.ai','pplx.ai']},
 {id:'youtube',label:'YouTube',domains:['youtube.com','youtu.be','youtube-nocookie.com','googlevideo.com','ytimg.com','youtubei.googleapis.com']},
 {id:'telegram',label:'Telegram Web',domains:['telegram.org','t.me','telegra.ph','telesco.pe']},
 {id:'instagram',label:'Instagram',domains:['instagram.com','cdninstagram.com']},
 {id:'facebook',label:'Facebook / Messenger',domains:['facebook.com','facebook.net','fb.com','fbcdn.net','messenger.com']},
 {id:'threads',label:'Threads',domains:['threads.net','threads.com','cdninstagram.com']},
 {id:'whatsapp',label:'WhatsApp Web',domains:['whatsapp.com','whatsapp.net']},
 {id:'discord',label:'Discord',domains:['discord.com','discord.gg','discordapp.com','discordapp.net','discord.media']},
 {id:'x',label:'X / Twitter',domains:['x.com','twitter.com','t.co','twimg.com']},
 {id:'signal',label:'Signal (сайт)',domains:['signal.org','signal.art']},
 {id:'viber',label:'Viber (сайт)',domains:['viber.com']},
 {id:'linkedin',label:'LinkedIn',domains:['linkedin.com','licdn.com']},
 {id:'snapchat',label:'Snapchat Web',domains:['snapchat.com','sc-cdn.net','snapkit.com']},
 {id:'amnezia',label:'Amnezia (сайты и документация)',domains:['amnezia.org','amnezia.net','amnezia.host']},
 {id:'spotify',label:'Spotify Web',domains:['spotify.com','scdn.co','spotifycdn.com']},
 {id:'twitch',label:'Twitch',domains:['twitch.tv','ttvnw.net','jtvnw.net','twitchcdn.net']},
 {id:'reddit',label:'Reddit',domains:['reddit.com','redd.it','redditstatic.com','redditmedia.com']},
 {id:'tiktok',label:'TikTok',domains:['tiktok.com','tiktokcdn.com','tiktokv.com']},
 {id:'hdrezka',label:'HDrezka',domains:['hdrezka.ag']},
 {id:'rutracker',label:'RuTracker',domains:['rutracker.org']},
]);
const DEFAULT_ROUTES=Object.freeze({groups:Object.freeze(['ai','youtube','telegram','instagram','facebook','threads','whatsapp','discord','x','amnezia']),custom:Object.freeze([])});
const corporateHost=h=>h===workDomain||h.endsWith('.'+workDomain);
function normalizeBrowserRoutes(value=DEFAULT_ROUTES){
 if(!value||typeof value!=='object'||Array.isArray(value)||!Array.isArray(value.groups)||!Array.isArray(value.custom)||Object.keys(value).some(k=>!['groups','custom'].includes(k)))throw Error('Некорректный список сайтов.');
 if(value.groups.length>100||value.custom.length>50)throw Error('Не более 50 дополнительных доменов.');
 const ids=new Set(SERVICE_GROUPS.map(g=>g.id));
 if(value.groups.some(x=>typeof x!=='string'||!ids.has(x)))throw Error('Неизвестная категория сайта.');
 const custom=value.custom.map(x=>{
   if(typeof x!=='string')throw Error('Указывай только домены.');
   const h=x.trim().toLowerCase().replace(/\.$/,'');
   if(h.length>253||!/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(h)||corporateHost(h)||h.endsWith('.local')||h.endsWith('.internal')||net.isIP(h))throw Error('Допустим только публичный домен без ссылки, порта и символов; рабочие домены исключены.');
   return h;
 });
 return {groups:[...new Set(value.groups)],custom:[...new Set(custom)]};
}
function makePac(routes,proxy){
 routes=normalizeBrowserRoutes(routes);proxy=normalizeLocalProxy(proxy);
 const domains=[...new Set([...SERVICE_GROUPS.filter(g=>routes.groups.includes(g.id)).flatMap(g=>g.domains),...routes.custom])];
 const target=(proxy.protocol==='http'?'PROXY':'SOCKS5')+' 127.0.0.1:'+proxy.port;
 return `function FindProxyForURL(url, host) {
 host = String(host).toLowerCase().replace(/\\.$/, '');
 if (host === "${workDomain}" || host.slice(-".${workDomain}".length) === ".${workDomain}" || host.slice(-6)===".local" || host.slice(-9)===".internal" || host === "localhost" || host.indexOf(".") < 0 || /^[0-9.]+$/.test(host) || host.indexOf(":") >= 0) return "DIRECT";
 var list = ${JSON.stringify(domains)};
 for (var i = 0; i < list.length; i++) { var d = list[i]; if (host === d || host.slice(-(d.length+1)) === "."+d) return ${JSON.stringify(target)}; }
 return "DIRECT";
}`;
}
function makeBrowserArgs(browser,userData,routes,proxy){
 if(!['chrome','yandex'].includes(browser))throw Error('Неизвестный браузер.');
 if(typeof userData!=='string'||!userData)throw Error('Папка личного профиля не определена.');
 const pac=Buffer.from(makePac(routes,proxy),'utf8').toString('base64');
 return ['--user-data-dir='+path.join(userData,'PersonalBrowsers',browser),'--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,'+pac,'--no-first-run','--no-default-browser-check','about:blank'];
}
function probeLocalPort(port,timeout=1000){
 if(!Number.isInteger(port)||port<1||port>65535)return Promise.resolve(false);
 return new Promise(resolve=>{
   const s=net.connect({host:'127.0.0.1',port});
   let done=false;const finish=value=>{if(done)return;done=true;clearTimeout(timer);s.destroy();resolve(value);};
   const timer=setTimeout(()=>finish(false),timeout);
   s.once('connect',()=>finish(true));s.once('error',()=>finish(false));s.once('close',()=>finish(false));
 });
}
function findBrowser(browser,env=process.env){
 if(!['chrome','yandex'].includes(browser))throw Error('Неизвестный браузер.');
 const relative=browser==='chrome'?['Google','Chrome','Application','chrome.exe']:['Yandex','YandexBrowser','Application','browser.exe'];
 return [env.LOCALAPPDATA,env.ProgramFiles,env['ProgramFiles(x86)']].filter(Boolean).map(root=>path.join(root,...relative)).find(file=>{try{return fs.statSync(file).isFile();}catch{return false;}});
}
async function openPersonalBrowser(browser,userData,routes,proxy){
 const exe=findBrowser(browser);
 if(!exe)throw Error(browser==='chrome'?'Chrome не найден. Установи его или выбери другой браузер.':'Яндекс Браузер не найден. Установи его или выбери Chrome.');
 if(!await probeLocalPort(proxy.port))throw Error('Локальный прокси не отвечает. Сначала включи его в VPN-клиенте.');
 const args=makeBrowserArgs(browser,userData,routes,proxy);
 await new Promise((resolve,reject)=>{
   const proc=spawn(exe,args,{shell:false,detached:true,stdio:'ignore',windowsHide:false});
   proc.once('error',reject);proc.once('spawn',()=>{proc.unref();resolve();});
 });
}
module.exports={SERVICE_GROUPS,DEFAULT_ROUTES,normalizeBrowserRoutes,makePac,makeBrowserArgs,probeLocalPort,findBrowser,openPersonalBrowser};
