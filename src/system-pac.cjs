'use strict';
const {workDomain}=require('./network-policy.cjs');
const http=require('node:http'),https=require('node:https'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{once}=require('node:events'),{execFileSync,spawn}=require('node:child_process');
const {SERVICE_GROUPS,normalizeBrowserRoutes,makePac}=require('./browser-routes.cjs');
const {normalizeLocalProxy}=require('./local-proxy.cjs');
function mergePac(corporate,routes,proxy){
 routes=normalizeBrowserRoutes(routes);proxy=normalizeLocalProxy(proxy);
 if(proxy.protocol!=='http')throw Error('Для системного режима выбери HTTP-прокси в VPN-клиенте.');
 if(typeof corporate!=='string'||corporate.length>1024*1024||[...corporate.matchAll(/function\s+FindProxyForURL\s*\(/g)].length!==1||corporate.includes('CorporateFindProxyForURL'))throw Error('Исходный корпоративный PAC не распознан; настройки не изменены.');
 const old=corporate.replace(/function\s+FindProxyForURL\s*\(/,'function CorporateFindProxyForURL(');
 const domains=[...new Set([...SERVICE_GROUPS.filter(g=>routes.groups.includes(g.id)).flatMap(g=>g.domains),...routes.custom])];
 return old+'\nfunction FindProxyForURL(url,host){host=String(host).toLowerCase().replace(/\\.$/,"");var list='+JSON.stringify(domains)+';if(host==="' + workDomain + '"||host.slice(-".' + workDomain + '".length)===".' + workDomain + '"||host.slice(-6)===".local"||host.slice(-9)===".internal"||host==="localhost"||host.indexOf(".")<0||/^[0-9.]+$/.test(host)||host.indexOf(":")>=0)return CorporateFindProxyForURL(url,host);for(var i=0;i<list.length;i++){var d=list[i];if(host===d||host.slice(-(d.length+1))==="."+d)return '+JSON.stringify('PROXY 127.0.0.1:'+proxy.port)+';}return CorporateFindProxyForURL(url,host);}\n';
}
const key='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const quote=x=>"'"+String(x).replace(/'/g,"''")+"'";
const enc=s=>Buffer.from(s,'utf16le').toString('base64');
const refresh=`Add-Type -Namespace Companion -Name WinInet -MemberDefinition '[DllImport("wininet.dll")] public static extern bool InternetSetOptionW(IntPtr h,int opt,IntPtr data,int length);'; [void][Companion.WinInet]::InternetSetOptionW([IntPtr]::Zero,39,[IntPtr]::Zero,0);[void][Companion.WinInet]::InternetSetOptionW([IntPtr]::Zero,37,[IntPtr]::Zero,0);`;
function ps(code){return execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',enc("$ErrorActionPreference='Stop';"+code)],{windowsHide:true,encoding:'utf8',timeout:8000});}
function read(){return JSON.parse(ps(`$p=Get-ItemProperty -LiteralPath ${quote(key)}; @{url=[string]$p.AutoConfigURL;enabled=[int]$p.ProxyEnable}|ConvertTo-Json -Compress`).trim());}
function write(url,expected){ps(`$p=Get-ItemProperty -LiteralPath ${quote(key)}; if ($p.AutoConfigURL -cne ${quote(expected)} -or [int]$p.ProxyEnable -ne 0) {throw 'PAC changed'}; Set-ItemProperty -LiteralPath ${quote(key)} -Name AutoConfigURL -Value ${quote(url)}; ${refresh}`);}
function watch(expected,previous){const code=`$ErrorActionPreference='SilentlyContinue'; Wait-Process -Id ${process.pid}; $p=Get-ItemProperty -LiteralPath ${quote(key)}; if([int]$p.ProxyEnable -eq 0 -and $p.AutoConfigURL -ceq ${quote(expected)}){Set-ItemProperty -LiteralPath ${quote(key)} -Name AutoConfigURL -Value ${quote(previous)}; ${refresh}}`;const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand',enc(code)],{windowsHide:true,detached:true,stdio:'ignore'});child.on('error',()=>{});child.unref();}
function fetchPac(url){return new Promise((resolve,reject)=>{let u;try{u=new URL(url);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||['localhost','127.0.0.1','::1'].includes(u.hostname))throw Error('Неожиданный исходный PAC');}catch(e){reject(e);return;}const req=(u.protocol==='https:'?https:http).get(u,{timeout:8000},res=>{if(res.statusCode!==200){res.resume();reject(Error('Исходный PAC недоступен: '+res.statusCode));return;}let size=0,chunks=[];res.on('data',d=>{size+=d.length;if(size>1024*1024){req.destroy(Error('PAC слишком большой'));return;}chunks.push(d);});res.on('end',()=>resolve(Buffer.concat(chunks).toString('utf8')));res.on('error',reject);});req.on('timeout',()=>req.destroy(Error('Таймаут исходного PAC')));req.on('error',reject);});}
const owned=/^http:\/\/127\.0\.0\.1:\d+\/proxy\.pac\?id=[a-f0-9]{16}$/;
function validRecord(item) {
  if(!item || typeof item.previous!=='string' || !owned.test(item.expected))return false;
  try {
    const address=new URL(item.previous);
    return ['http:','https:'].includes(address.protocol) && !address.username && !address.password &&
      !['localhost','127.0.0.1','[::1]'].includes(address.hostname);
  } catch {return false;}
}
function saveRecord(file,value){
  const temp=file+'.'+crypto.randomUUID()+'.tmp';
  try {fs.writeFileSync(temp,JSON.stringify(value),{flag:'wx',mode:0o600});fs.renameSync(temp,file);}
  finally {try{fs.unlinkSync(temp);}catch{}}
}
class SystemPac{
 constructor(dir,options={}){this.file=path.join(dir,'system-pac-backup.json');this.history=options.remember?path.join(dir,'system-pac-history.json'):null;this.port=options.port??18902;this.os={read:options.read||read,write:options.write||write,fetchPac:options.fetchPac||fetchPac,watch:options.watch||watch};this.server=null;this.backup=null;this.active=false;this.generation=0;this.offline=false;this.ciscoStatus=options.ciscoStatus||(()=> 'unknown');}
 records(){
   if(!this.history||!fs.existsSync(this.history))return [];
   const data=JSON.parse(fs.readFileSync(this.history,'utf8'));
   return Array.isArray(data)?data.filter(validRecord).slice(0,8):[];
 }
 remember(item) {
   if(this.history && validRecord(item))saveRecord(this.history,[item,...this.records().filter(r=>r.expected!==item.expected)].slice(0,8));
 }
 recover(current) {
   if(this.active)return false;
   let record;
   if(fs.existsSync(this.file)){
     record=JSON.parse(fs.readFileSync(this.file,'utf8'));
     if(!validRecord(record))throw Error('Повреждена резервная копия PAC. Проверьте настройки Windows.');
     this.remember(record);
   }
   if(!record&&!this.history)return false;
   current=current||this.os.read();
   if(current.enabled!==0)return false;
   const match=record?.expected===current.url?record:owned.test(current.url)&&this.records().find(r=>r.expected===current.url);
   if(match){
     this.os.write(match.previous,match.expected);
     if(this.os.read().url!==match.previous)throw Error('Windows не восстановила предыдущий PAC.');
   }
   if(record)fs.unlinkSync(this.file);
   return !!match;
 }
 async resumeCorporate(routes,proxy) {
   if (!this.active || !this.offline || this.ciscoStatus() !== 'connected') return;
   // Never replace a PAC installed by another program while the VPN was starting.
   const current = this.os.read();
   if (current.url !== this.backup.expected || current.enabled !== 0) {
     this.disable();
     return;
   }
   // Restore the original before fetching. A failed fetch must leave Windows
   // on its corporate settings, never on the temporary direct rules.
   await this.enable(routes,proxy,this.backup.previous);
 }
 async enable(routes,proxy,expectedOriginal) {
   if (!process.env.COMPANION_WORK_DOMAIN) throw Error('Перед включением PAC задайте рабочий домен COMPANION_WORK_DOMAIN.');
   if (this.active) this.disable();
   const gen = ++this.generation;
   let original = this.os.read();
   if(owned.test(original.url)&&original.enabled===0){
     if(!this.recover(original))throw Error('Windows ссылается на старый PAC, для которого нет резервной копии. Проверьте адрес сценария в настройках прокси Windows.');
     original=this.os.read();
   }
   if (expectedOriginal && original.url !== expectedOriginal) return;
   if (original.enabled !== 0 || !original.url) throw Error('Нужен исходный автоматический PAC без ручного системного прокси. Настройки не изменены.');
   let corporate, offline = false;
   try {
     corporate = await this.os.fetchPac(original.url);
   } catch (error) {
     if (gen !== this.generation) throw Error('Включение отменено.');
     const dnsFailure = ['ENOTFOUND','EAI_AGAIN'].includes(error.code);
     if (!dnsFailure) throw error;
     const source = new URL(original.url);
     if (this.ciscoStatus() !== 'disconnected' ||
         !require('./network-policy.cjs').restoreUrl || source.href !== require('./network-policy.cjs').restoreUrl ||
         !['http:','https:'].includes(source.protocol) || source.username || source.password) {
       throw Error('Не удалось найти сервер корпоративного PAC. Проверь подключение к рабочей сети и повтори попытку.');
     }
     offline = true;
   }
   if (gen !== this.generation) throw Error('Включение отменено.');
   if (offline && normalizeLocalProxy(proxy).protocol !== 'http') throw Error('Для системного режима выбери HTTP-прокси в VPN-клиенте.');
   const data = Buffer.from(offline ? makePac(routes,proxy) : mergePac(corporate,routes,proxy));
   const server = http.createServer((req,res)=>{
     if (!['GET','HEAD'].includes(req.method) || req.url!==this.backup?.expected.slice(this.backup.expected.indexOf('/proxy.pac'))) {
       res.writeHead(404);res.end();return;
     }
     res.writeHead(200,{'Content-Type':'application/x-ns-proxy-autoconfig','Cache-Control':'no-store','Content-Length':data.length});
     res.end(data);
   });
   this.server = server;
   try {
     server.listen(this.port,'127.0.0.1');
     await once(server,'listening');
     if (gen !== this.generation) throw Error('Включение отменено.');
     const current = this.os.read();
     if (current.url !== original.url || current.enabled !== 0) throw Error('Исходный PAC изменился.');
     if (offline && this.ciscoStatus() !== 'disconnected') throw Error('Состояние Cisco изменилось. Повтори подключение.');
     const expected = 'http://127.0.0.1:'+server.address().port+'/proxy.pac?id='+crypto.randomBytes(8).toString('hex');
     const backup = {previous:original.url,expected};
     this.remember(backup);
     saveRecord(this.file,backup);
     this.backup = backup;
     this.os.watch(expected,original.url);
     this.os.write(expected,original.url);
     if (this.os.read().url !== expected) throw Error('Windows не приняла PAC');
     this.active = true;
     this.offline = offline;
     server.on('error',()=>{if (this.server === server) try{this.disable();}catch{}});
   } catch (error) {
     if (this.server === server) {try{this.disable();}catch{}}
     else server.close();
     throw error;
   }
 }
 disable(){
   ++this.generation;
   if(this.backup){
     const current=this.os.read();
     if(current.url===this.backup.expected&&current.enabled===0){
       this.os.write(this.backup.previous,this.backup.expected);
       if(this.os.read().url!==this.backup.previous)throw Error('Не удалось восстановить исходный PAC в Windows.');
     }
     if(fs.existsSync(this.file))fs.unlinkSync(this.file);
   }
   this.offline=false;this.backup=null;this.active=false;
   this.server?.close();this.server=null;
 }
}
module.exports={mergePac,SystemPac};
