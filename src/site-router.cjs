'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { WindowsPac } = require('./win-pac.cjs');
const { GROUPS, defaults, normalize, normalizeDomain, routeFor, makePac, checkPac, protectedDomains } = require('./site-rules.cjs');

const unavailable = 'Не удалось получить правила Windows. Проверь подключение к рабочей сети.';
const external = 'Настройки прокси изменены другой программой. Её настройки сохранены.';
const managed = 'Прокси настроен вручную или управляется организацией. Настройки Windows сохранены.';
const backupError = 'Не удалось восстановить настройки прокси Windows. Повтори проверку.';
const localURL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/[0-9a-f]{32}\/proxy\.pac$/;
const token = () => randomBytes(16).toString('hex');
function validateSource(value) {
  if (value === '') return;
  let url;
  try { url = new URL(value); } catch {}
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      /^(?:localhost\.?|127\.|0\.|\[|.*\.localhost\.?$)/i.test(url.hostname) ||
      value.length > 8192 || /[\0-\x1f\x7f]/.test(value))
    throw new Error('Уже используется локальный или несовместимый прокси. Настройки Windows сохранены.');
}

// Fetch the URL Windows already uses. No credentials, redirects or execution of the script.
async function downloadPac(value) {
  validateSource(value);
  if (!value) return null;
  const url = new URL(value);
  const get = url.protocol === 'https:' ? https.get : http.get;
  const fetchOnce = async family => {
    const limit = 1024 * 1024;
    const signal = AbortSignal.timeout(5500);
    const req = get(url, { family, signal, agent:false, headers:{ 'Accept-Encoding':'identity' } });
    const [res] = await once(req, 'response');
    req.on('error', () => {});
    if (res.statusCode !== 200 || Number(res.headers['content-length']) > limit) {
      res.destroy();
      throw new Error(unavailable);
    }
    const parts = [];
    let count = 0;
    for await (const part of res) {
      count += part.length;
      if (count > limit) throw new Error(unavailable);
      parts.push(part);
    }
    return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts));
  };
  try { return await fetchOnce(4); } catch {
    try { return await fetchOnce(0); } catch { throw new Error(unavailable); }
  }
}

function atomic(file, data) {
  const tmp = file + '.' + token() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { flag:'wx', mode:0o600, flush:true });
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    throw new Error('Не удалось сохранить настройки сайтов.');
  }
}
function readJSON(file, limit=65536) {
  if (fs.statSync(file).size > limit) throw Error();
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
// Keep a single validated source. Both its URL and its contents are private.
class PacCache {
  constructor(dir, storage){
    this.file=path.join(dir,'site-pac-cache.json');
    this.storage=storage;
    this.entry=null;
    try {
      if(!storage?.isEncryptionAvailable()||!fs.existsSync(this.file)) return;
      const {sealed}=readJSON(this.file,10*1024*1024);
      if(typeof sealed!=='string') return;
      const {source,original}=JSON.parse(storage.decryptString(Buffer.from(sealed,'base64')));
      if(!source || typeof source!=='string' || typeof original!=='string') return;
      validateSource(source);
      checkPac(original);
      this.entry={source,original};
    } catch { /* Ignore a corrupt cache and use the live source. */ }
  }
  get(source){return this.entry?.source===source ? this.entry.original : null;}
  remember(source,original){
    if(!source||this.get(source)===original) return;
    this.entry={source,original};
    if(!this.storage) return;
    if(!this.storage.isEncryptionAvailable()) throw Error();
    const sealed=this.storage.encryptString(JSON.stringify(this.entry)).toString('base64');
    atomic(this.file,{sealed});
  }
}
async function servePac(body) {
  const endpoint = '/' + token() + '/proxy.pac';
  const data = Buffer.from(body);
  const server = http.createServer({requestTimeout:4000, headersTimeout:4000, maxHeaderSize:8192}, (req,res) => {
    if (req.url !== endpoint || req.headers.host !== '127.0.0.1:' + server.address()?.port ||
        !['GET','HEAD'].includes(req.method)) {
      res.writeHead(404, {Connection:'close'}); res.end(); return;
    }
    res.writeHead(200, {
      'Content-Type':'application/x-ns-proxy-autoconfig; charset=utf-8',
      'Content-Length':data.length, 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff',
      'Content-Security-Policy':"default-src 'none'; sandbox", 'Connection':'close'
    });
    res.end(req.method === 'GET' ? data : undefined);
  });
  // Never forward any traffic received on the PAC-only listener.
  server.on('connect', (_,socket) => socket.destroy());
  server.maxConnections=24;
  server.listen({host:'127.0.0.1', port:0, exclusive:true});
  await once(server,'listening');
  const expected = 'http://127.0.0.1:' + server.address().port + endpoint;
  return { server, expected, close(){ server.close(); server.closeAllConnections?.(); } };
}

class SiteRouter {
  constructor({dir, ports, connection, changed, safeStorage, os=new WindowsPac(), fetchPac=downloadPac, log=()=>{}, interval=60000}) {
    Object.assign(this,{ports,connection,changed,os,fetchPac,log,interval});
    this.file=path.join(dir,'site-routes.json');
    this.backup=path.join(dir,'site-pac-restore.json');
    this.cache=new PacCache(dir,safeStorage);
    this.ciscoUntil=0;
    this.rules=defaults();
    this.enabled=false;
    this.active=null;
    this.busy=false;
    this.closing=false;
    this.error='';
    this.waiting='';
    this.started=false;
    this.pendingRecovery=fs.existsSync(this.backup);
    try {
      const saved=readJSON(this.file);
      if(typeof saved.enabled!=='boolean') throw Error();
      this.rules=normalize(saved.rules);
      this.enabled=saved.enabled;
    } catch (e) {
      if(e.code!=='ENOENT') this.error='Не удалось прочитать список сайтов. Проверь правила и сохрани их заново.';
    }
  }
  get copilotRoute(){
    return routeFor('copilot.com', this.rules);
  }
  async prepareCopilot(){
    if(this.busy) await this.operation;
    if(this.closing || !this.enabled) return false;
    // Check Windows again before opening a browser tab after a network change.
    await this.refresh();
    if(this.closing||!this.enabled||this.busy||!this.active||this.active.failed||this.error||this.switching) return false;
    const route=this.copilotRoute;
    return route==='normal' || Boolean(this.connection()[route]);
  }
  snapshot(){
    const count=Object.values(this.rules.groups).concat(this.rules.custom.map(x=>x.route)).filter(v=>v!=='normal').length;
    return {enabled:this.enabled, active:!!this.active, cached:!!this.active?.cached, busy:this.busy, error:this.error, waiting:this.waiting, count, copilot:this.copilotRoute};
  }
  read(){ return {ok:true,sites:this.snapshot(),groups:GROUPS,rules:this.rules}; }
  check({input,rules}){
    const host=normalizeDomain(input);
    return {ok:true,host,route:routeFor(host,normalize(rules))};
  }
  start(activate=false){
    // Only the explicitly requested local upgrade passes this flag. Never
    // overwrite a previous off switch or an existing set of site choices.
    if(activate && !this.pendingRecovery && !fs.existsSync(this.file)){
      try {
        atomic(this.file,{enabled:true,rules:this.rules});
        this.enabled=true;
      } catch { this.error='Не удалось сохранить настройки сайтов.'; }
    }
    this.started=true;
    this.signature=this.networkKey();
    this.cisco=this.connection().cisco;
    if(this.enabled||this.pendingRecovery) this.schedule(5);
  }
  networkKey(){
    const c=this.connection();
    return JSON.stringify([c.main,c.ai,c.cisco,c.disconnected]);
  }
  note(){
    if(!this.started||this.closing||!this.enabled) return;
    const key=this.networkKey();
    const cisco=this.connection().cisco;
    if(cisco!==this.cisco){
      this.cisco=cisco;
      this.ciscoUntil=Date.now()+15000;
      // Cisco may restore the original PAC seconds after reporting its status.
      clearTimeout(this.settle);
      this.settle=setTimeout(()=>this.schedule(),6500);
      this.settle.unref?.();
    }
    if(this.signature!==key){ this.signature=key; this.schedule(450); }
  }
  schedule(delay=0){
    if(this.closing||!this.started||(!this.enabled&&!this.pendingRecovery)) return;
    clearTimeout(this.debounce);
    this.debounce=setTimeout(()=>{ this.debounce=null;void this.refresh(); },delay);
    this.debounce.unref?.();
  }
  poll(){
    clearInterval(this.timer);
    if(!this.closing&&(this.enabled||this.pendingRecovery)&&this.interval){
      this.timer=setInterval(()=>this.schedule(),this.interval);
      this.timer.unref?.();
    }
  }
  async save({enabled,rules}){
    if(typeof enabled!=='boolean') throw new Error('Проверь переключатель маршрутов.');
    if(this.busy||this.closing) throw new Error('Дождись применения настроек.');
    if(enabled) protectedDomains();
    const clean=normalize(rules);
    if(enabled && ![...Object.values(clean.groups),...clean.custom.map(x=>x.route)].some(x=>x!=='normal'))
      throw new Error('Назначь хотя бы одному сайту VPS или отключи маршрутизацию.');
    atomic(this.file,{enabled,rules:clean});
    this.enabled=enabled;
    this.rules=clean;
    return this.refresh();
  }
  async refresh(force=false){
    if(this.closing) return this.read();
    if(this.busy) { this.again=true; return this.read(); }
    this.busy=true;
    const lastError=this.error;
    this.waiting=''; this.error='';
    this.changed();
    this.operation=this.sync(force).catch(async e=>{
      // Never expose a previous PAC URL, a Windows error, or a domain to the log.
      this.error=e instanceof Error && e.message && /^[А-ЯЁ]/.test(e.message) ? e.message : 'Не удалось применить маршруты сайтов.';
      if(this.error!==lastError) this.log({component:'sites',event:'failed'});
      if (this.active || this.switching) {
        try { await this.restore(); } catch { this.error=backupError; }
      }
    }).finally(()=>{
      this.busy=false;
      this.poll();
      if(!this.closing) this.changed();
      if(this.again) { this.again=false; this.schedule(300); }
    });
    await this.operation;
    return this.read();
  }
  async recover(){
    if(!this.pendingRecovery||this.active) return;
    try{
      const b=readJSON(this.backup);
      if(!Array.isArray(b.urls)||b.urls.length<1||b.urls.length>2||b.urls.some(u=>!localURL.test(u))||
        typeof b.previous!=='string'||typeof b.exists!=='boolean'||(!b.exists&&b.previous)) throw Error();
      validateSource(b.previous);
      const now=await this.os.read();
      if(b.urls.includes(now.url) && !await this.os.replace(now.url,b.previous,b.exists)) throw Error();
      this.removeBackup();
    }catch{throw new Error(backupError);}
  }
  removeBackup(){
    try { fs.unlinkSync(this.backup); } catch(e){ if(e.code!=='ENOENT') throw new Error(backupError); }
    this.pendingRecovery=false;
  }
  retire(handle){
    handle.watch?.stop();
    handle.close();
  }
  async restore(){
    // A timed-out setter can still have committed. Keep both PAC servers and
    // observers alive until Windows tells us which one, if any, it uses.
    const handles=[this.active,this.switching].filter(Boolean);
    if(!handles.length) return this.recover();
    let restored=false;
    try{
      const current=handles.length===1?handles[0].expected:(await this.os.read()).url;
      const h=handles.find(v=>v.expected===current);
      if(h){
        restored=await this.os.replace(h.expected,h.previous,h.exists);
        if(!restored){
          const check=await this.os.read();
          if(handles.some(v=>v.expected===check.url)) throw Error();
        }
      }
    }catch{throw new Error(backupError);}
    this.active=null; this.switching=null;
    for(const h of handles)this.retire(h);
    this.removeBackup();
    this.log({component:'sites',event:restored?'restored':'external'});
  }
  async pause(message){
    this.enabled=false;
    this.error=message;
    try { await this.restore(); } finally { atomic(this.file,{enabled:false,rules:this.rules}); }
  }
  networkReset(old,now,cisco){
    if(!old||now.manual||now.managed) return false;
    // Never take over an unrelated PAC. Cisco can restore the exact previous
    // source, or switch between verified direct LAN and the saved source.
    if(now.url && now.url===old.previous) return true;
    if(old.cisco===cisco && Date.now()>this.ciscoUntil) return false;
    return now.url ? !old.previous && !!this.cache.get(now.url) : now.direct===true;
  }
  async retryReset(old,now){
    if(!this.networkReset(old,now,this.connection().cisco)) return this.pause(external);
    await this.restore();
    // Avoid a tight loop if Windows repeatedly rejects an otherwise valid PAC.
    if(!this.lastRetry || Date.now()-this.lastRetry>15000){
      this.lastRetry=Date.now();
      this.again=true;
    } else this.waiting='Ждём завершения настройки сети Windows';
  }
  async source(previous,cisco,old,force){
    if(!previous) return {original:null,cached:false};
    const saved=this.cache.get(previous);
    if(saved && !force && cisco!=='connected' && cisco!=='unsupported'){
      return {original:saved,cached:true};
    }
    if(old && !force && !old.cached && old.cisco===cisco && Date.now()-old.fetched<300000)
      return {original:old.original,cached:false};
    try {
      const original=await this.fetchPac(previous);
      checkPac(original);
      return {original,cached:false,fresh:true};
    } catch {
      if(saved) return {original:saved,cached:true};
      // A configured but unreachable PAC must never turn into DIRECT.
      throw new Error(unavailable);
    }
  }
  record(handle,before){
    if(handle.previous && !handle.cached){
      try { this.cache.remember(handle.previous,handle.original); }
      catch { this.log({component:'sites',event:'cache-failed'}); }
    }
    const event=handle.cached?'fallback':before?.cached?'refreshed':'applied';
    if(!before || before.cached!==handle.cached || before.body!==handle.body)
      this.log({component:'sites',event});
  }
  async sync(force){
    if(this.switching) await this.restore();
    await this.recover();
    const c=this.connection();
    if(!this.enabled||this.closing) return this.restore();
    if(this.active?.failed) return this.pause('Защита настроек остановлена. Проверь и включи маршруты повторно.');
    if(!c.main && !c.ai && (!this.active||c.disconnected)){
      this.waiting='Ожидаем подключения VPS';
      return this.restore();
    }
    const key=this.networkKey();
    const now=await this.os.read();
    let old=this.active;
    if(now.manual||now.managed) return this.pause(managed);
    if(old && now.url!==old.expected){
      if(!this.networkReset(old,now,c.cisco)) return this.pause(external);
      // The currently installed PAC already belongs to Windows. Release the
      // old listener without attempting to restore over this new LAN state.
      this.retire(old);
      this.active=old=null;
      this.removeBackup();
    }
    const previous=old ? old.previous : now.url;
    const exists=old ? old.exists : now.exists;
    validateSource(previous);
    if(!previous && !old && now.direct!==true){
      this.waiting='Ждём доступных правил Windows. Автопоиск прокси сохранён.';
      return;
    }
    let source;
    try { source=await this.source(previous,c.cisco,old,force); }
    catch(error){
      if(key!==this.networkKey()){ this.again=true; return; }
      throw error;
    }
    const {original,cached,fresh}=source;
    if(this.closing) return;
    if(key!==this.networkKey()){ this.again=true; return; }
    const body=makePac(original,this.rules,this.ports);
    const meta={original,body,previous,exists,cisco:c.cisco,cached,fetched:fresh?Date.now():old?.fetched||0};
    const routes=new Set([...Object.values(this.rules.groups),...this.rules.custom.map(x=>x.route)]);
    if(!c.ai && routes.has('ai')) this.waiting='VPS для AI отключён';
    if(!c.main && routes.has('main')) this.waiting=this.waiting?'Оба VPS недоступны':'Основной VPS отключён';
    if(old && body===old.body){
      this.record(meta,old);
      Object.assign(old,meta);
      return;
    }
    const next=Object.assign(await servePac(body),meta);
    const failed=()=>{
      next.failed=true;
      if(this.active===next && !this.closing) {
        this.schedule(0);
      }
    };
    next.server.on('error',failed);
    try{
      next.watch=await this.os.watch(next.expected,previous,exists);
      next.watch.onExit(failed);
      if(next.failed||this.closing) throw new Error('Настройка прокси прервана.');
      if(key!==this.networkKey()){ this.retire(next); this.again=true; return; }
      // Cover both URLs while swapping. On a crash the next startup can restore either.
      atomic(this.backup,{previous,exists,urls:old?[old.expected,next.expected]:[next.expected]});
      this.pendingRecovery=true;
      this.switching=next;
      const ok=await this.os.replace(now.url,next.expected,true,now.exists);
      if(!ok) return this.retryReset(old||next,await this.os.read());
      this.active=next;
      this.switching=null;
      if(old) this.retire(old);
      if (this.closing) return this.restore();
      const verified=await this.os.read();
      if(next.failed) return this.pause('Не удалось подтвердить правила Windows. Маршрутизация остановлена.');
      if(verified.url!==next.expected) return this.retryReset(next,verified);
      if(verified.manual||verified.managed) return this.pause(managed);
      this.record(next,old);
    } catch(e){
      if(this.active!==next && this.switching!==next) this.retire(next);
      throw e;
    }
  }
  get needsShutdown(){return this.busy||!!this.active||this.pendingRecovery;}
  async stop(){
    this.closing=true;
    clearTimeout(this.debounce);clearTimeout(this.settle);clearInterval(this.timer);
    await this.operation;
    try { await this.restore(); } catch { /* Keep watchdog and recovery marker for exit. */ }
  }
}
module.exports={SiteRouter,downloadPac,servePac};
