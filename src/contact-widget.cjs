'use strict';
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const CHAT_ORIGIN='https://telemost.360.yandex.ru',CHAT_HOSTS=new Set(['telemost.360.yandex.ru','telemost.yandex.ru']);
const invalid=()=>new Error('Укажи название и точную ссылку на личный или групповой чат Яндекс Телемоста.');
function plain(v){return v&&typeof v==='object'&&!Array.isArray(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v));}
function validateContactAvatar(v){
 if(v===''||v===null)return '';
 if(typeof v!=='string'||v.length>100000)throw Error('Аватар должен быть небольшой картинкой PNG или JPEG.');
 const m=/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(v);
 if(!m)throw Error('Аватар должен быть небольшой картинкой PNG или JPEG.');
 const b=Buffer.from(m[2],'base64'),fail=()=>{throw Error('Некорректный аватар PNG или JPEG.');};
 if(b.length>65536||b.toString('base64')!==m[2])fail();
 let w,h;
 if(m[1]==='png'){
   if(b.length<45||!b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))||b.readUInt32BE(8)!==13||b.subarray(12,16).toString('ascii')!=='IHDR'||b.subarray(-12,-4).toString('hex')!=='0000000049454e44')fail();
   w=b.readUInt32BE(16);h=b.readUInt32BE(20);
 }else{
   if(b.length<10||b[0]!==0xff||b[1]!==0xd8||b.at(-2)!==0xff||b.at(-1)!==0xd9)fail();
   for(let p=2;p+3<b.length;){
     if(b[p++]!==0xff)fail();while(b[p]===0xff)p++;const marker=b[p++];if(marker===0xda||marker===0xd9)break;
     if(p+2>b.length)fail();const len=b.readUInt16BE(p);if(len<2||p+len>b.length)fail();
     if([0xc0,0xc1,0xc2].includes(marker)){if(len<8)fail();h=b.readUInt16BE(p+3);w=b.readUInt16BE(p+5);break;}
     p+=len;
   }
 }
 if(!w||!h||w>512||h>512)fail();
 return v;
}
function validateContactConfig(v){
 if(!plain(v)||Object.keys(v).some(k=>!['name','chatUrl','avatar'].includes(k))||!Object.hasOwn(v,'name')||!Object.hasOwn(v,'chatUrl')||typeof v.name!=='string'||typeof v.chatUrl!=='string')throw invalid();
 if(/[\u0000-\u001f\u007f]/.test(v.name)||/[\u0000-\u001f\u007f]/.test(v.chatUrl))throw invalid();
 const name=v.name.trim(),chatUrl=v.chatUrl.trim(),avatar=Object.hasOwn(v,'avatar')?{avatar:validateContactAvatar(v.avatar)}:{};
 if(!name&&!chatUrl)return {name:'',chatUrl:'',...avatar};
 if(!name||name.length>64||chatUrl.length>1024||!/^https:\/\/telemost(?:\.360)?\.yandex\.ru\//i.test(chatUrl))throw invalid();
 let u;try{u=new URL(chatUrl);}catch{throw invalid();}
 if(!CHAT_HOSTS.has(u.hostname)||u.protocol!=='https:'||u.username||u.password||u.port||u.hash||u.search&&u.search!=='?skip_app=1')throw invalid();
 // Check the raw URL path as well, because URL normalizes dot segments.
 const raw=chatUrl.slice(chatUrl.indexOf('/',8)).split('?')[0];u.search='';
 if(raw.startsWith('/user/')){
   if(u.origin!==CHAT_ORIGIN||!/^\/user\/[A-Za-z0-9._~-]{1,256}$/.test(raw)||raw!==u.pathname||['.','..'].includes(raw.slice(6)))throw invalid();
 }else if(raw.startsWith('/chats/')){
   const id=raw.slice(7).replace(/%2f/gi,'/');
   if(id.length>512||!id.split('/').every(part=>/^[A-Za-z0-9._~-]+$/.test(part)&&!['.','..'].includes(part))||u.pathname!==raw)throw invalid();
 }else throw invalid();
 return {name,chatUrl:u.href,...avatar};
}
function contactLinks(config,available=false){
 const v=validateContactConfig(config);if(!v.chatUrl)return {chatUrl:null,callUrl:null,videoUrl:null,webUrl:null,callAvailable:false,kind:null};
 const pathname=new URL(v.chatUrl).pathname,kind=pathname.startsWith('/chats/')?'group':'private';
 const id=kind==='private'?pathname.slice('/user/'.length):null;
 const callUrl=kind==='private'&&available===true?'messenger://call/create/private?user_id='+encodeURIComponent(id):null;
 const web=new URL(v.chatUrl);web.searchParams.set('skip_app','1');return {chatUrl:v.chatUrl,callUrl,videoUrl:callUrl||web.href,webUrl:web.href,callAvailable:!!callUrl,kind};
}
// Read Windows URL protocol registration only. No shell calls or registry changes.
function contactCallAvailable(platform=process.platform,run=execFileSync,exists=fs.existsSync){
 if(platform!=='win32')return false;
 try{
  const reg=path.win32.join(process.env.SystemRoot||'C:\\Windows','System32','reg.exe'),key='HKCR\\messenger',options={encoding:'utf8',windowsHide:true,timeout:1500,maxBuffer:16384,stdio:['ignore','pipe','ignore']};
  const protocol=run(reg,['query',key,'/v','URL Protocol'],options);
  if(!/URL Protocol\s+REG_(?:EXPAND_)?SZ\b/i.test(protocol))return false;
  const raw=run(reg,['query',key+'\\shell\\open\\command','/ve'],options);
  const command=/REG_(?:EXPAND_)?SZ\s+"([^"]+\.exe)"\s+([^\r\n]+)/i.exec(raw);
  if(!command||!/(?:^|\s)"?%1"?(?:\s|$)/i.test(command[2]))return false;
  const exe=path.win32.normalize(command[1]),base=path.win32.basename(exe);
  if(!/^(?:YandexTelemost|YandexMessenger|Yandex\.Messenger)\.exe$/i.test(base))return false;
  const roots=[process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA].filter(Boolean).map(x=>path.win32.join(x,'Yandex').toLowerCase()+'\\');
  return roots.some(x=>exe.toLowerCase().startsWith(x))&&exists(exe);
 }catch{return false;}
}
module.exports={validateContactConfig,validateContactAvatar,contactLinks,contactCallAvailable};
