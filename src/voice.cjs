'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { execFile } = require('node:child_process');
const { Client } = require('ssh2');
const { sc, serviceName, probeService, runRepair, problem, repairMessage } = require('./voice-service.cjs');
const ZERO = Buffer.alloc(8);
function publicHost(host) {
  if (!net.isIPv4(host)) return false;
  const [a,b,c]=host.split('.').map(Number);
  return a>0 && a!==10 && a!==127 && a<224 && !(a===169&&b===254) && !(a===192&&(b===168||b===0))
    && !(a===172&&b>=16&&b<=31) && !(a===100&&b>=64&&b<=127) && !(a===198&&(b===18||b===19||b===51&&c===100))
    && !(a===203&&b===0&&c===113);
}
function recent(text, now=Date.now()) {
  let endpoint=null, ping=null, leave=0, activity=0;
  for (const line of text.split('\n')) {
    if (!line.includes('TryConnect: ') && !line.includes('Ping received from ') && !line.includes('[VOICE_DISCONNECT]') && !line.includes('RTC connection state:')) continue;
    const match = /^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3})\]/.exec(line);
    if(!match) continue;
    const time=Date.parse(match[1].replace(' ','T'));
    if(!Number.isFinite(time) || time>now+3000 || now-time>52000)continue;
    const start=/\(udp_socket\.cpp:\d+\): TryConnect: ([0-9.]+):(\d+) with ssrc: \d+/.exec(line);
    const pong=/\(socket_client\.cpp:\d+\): Ping received from ([0-9.]+):(\d+), seq: \d+, rtt: (\d+)/.exec(line);
    const hit = start || pong;
    if (hit && publicHost(hit[1]) && Number(hit[2])>=1024 && Number(hit[2])<=65535) {
      endpoint={ip:hit[1],port:Number(hit[2])};activity=time;
      ping=pong && now-time<14500?Number(pong[3]):null;
    }
    if (line.includes('[VOICE_DISCONNECT]') || /RTC connection state: .+ => DISCONNECTED\s*$/.test(line)) leave=time;
  }
  if(!endpoint || leave>activity && now-leave>1900) return null;
  return {...endpoint,ping,activity};
}
// A single burst of audio diagnostics can push TryConnect out of a fixed tail
// before the first timer tick. Consume appended bytes, retaining only event
// records. Also handle a partial final line and replacement of Discord's log.
async function readRecent(file, cursor={}) {
  const fd=await fs.promises.open(file,'r');
  try{
    const stat=await fd.stat();
    const id=stat.dev+':'+stat.ino+':'+stat.birthtimeMs;
    let reset=cursor.id!==id || stat.size<cursor.offset ||
      (stat.size===cursor.offset && stat.mtimeMs!==cursor.mtimeMs);
    // A file can be truncated and grow past our cursor between two polls.
    if(!reset && stat.size!==cursor.offset && cursor.anchor?.length) {
      const sample=Buffer.alloc(cursor.anchor.length);
      await fd.read(sample,0,sample.length,cursor.offset-sample.length);
      if(!sample.equals(cursor.anchor))reset=true;
    }
    const maxBytes=6*1024*1024;
    const start=Math.max(reset?0:cursor.offset,stat.size-maxBytes);
    const length=stat.size-start;
    if(!reset && !length)return recent(cursor.events);
    const data=Buffer.alloc(length);
    const {bytesRead}=await fd.read(data,0,length,start);
    const previous=reset||start!==cursor.offset?'':cursor.partial;
    const lines=(previous+data.toString('utf8',0,bytesRead)).split('\n');
    const partial=lines.pop().slice(-512);
    const keep=(reset?'':cursor.events).split('\n').filter(Boolean);
    for (const line of lines) {
      if(line.includes('TryConnect: ') || line.includes('Ping received from ') ||
        line.includes('[VOICE_DISCONNECT]') || line.includes('RTC connection state:'))keep.push(line.slice(0,320));
    }
    const anchor=Buffer.from(data.subarray(Math.max(0,bytesRead-256),bytesRead));
    Object.assign(cursor,{id,offset:start+bytesRead,mtimeMs:stat.mtimeMs,partial,anchor,events:keep.slice(-48).join('\n')});
    return recent(cursor.events);
  } finally {await fd.close();}
}
function framed(stream,local,callback,error) {
  let buffer=Buffer.alloc(0);
  stream.on('data',data=>{
    buffer=buffer.length?Buffer.concat([buffer,data]):data;
    while(buffer.length>=2) {
      const n=buffer.readUInt16BE(0);
      if (n>4096 && !(local && (n===65534||n===65535))) return error();
      const size=n===65535?7:n===65534?2:n+2;
      if(buffer.length<size)return;
      const frame=buffer.subarray(0,size);
      buffer=buffer.subarray(size);
      callback(n,frame);
    }
  });
}
function requestHelper(pipeName,callback) {
  execFile(sc,['start',serviceName,pipeName],{windowsHide:true,timeout:14000},callback);
}
class Voice {
  constructor({changed,log,resources,appData,probe=probeService,repair=runRepair}){
    this.changed=changed;this.log=log;
    this.watcher=null;this.retryAt=0;this.failures=0;
    this.resources=resources;this.probe=probe;this.repair=repair;
    this.serviceIssue=null;this.checking=null;this.lastCheck=0;
    this.file=path.join(appData,'discord','logs','discord-webrtc_0');
    this.value={enabled:false,status:'off'};this.job=null;
  }
  update(status,message='',pingMs=null){
    const value={enabled:!!this.job,status,message,pingMs};
    if(JSON.stringify(value)===JSON.stringify(this.value))return;
    if(this.value.status!==status || this.value.message!==message)this.log({component:'voice',event:status,message});
    this.value=value;this.changed();
  }
  // Service health is independent of the call and proxy. Neither an idle poll nor
  // a manual disconnect should hide a missing registration or dismiss a repair.
  setIssue(issue){
    if(JSON.stringify(this.serviceIssue)===JSON.stringify(issue))return;
    this.serviceIssue=issue;
    if(!issue){this.retryAt=0;this.failures=0;}
    this.log({component:'voice',event:issue?.busy?'repairing':issue?'service-error':'service-restored',code:issue?.code||0});
    this.changed();
  }
  async checkService(maxAge=0){
    if(this.job || this.serviceIssue?.busy)return;
    if(this.checking)return this.checking;
    if(Date.now()-this.lastCheck<maxAge)return;
    this.checking=(async()=>{
      const issue=await this.probe().catch(()=>problem(-1));
      if(!this.lastCheck && !issue)this.log({component:'voice',event:'service-verified'});
      this.lastCheck=Date.now();
      if(!this.job && !this.serviceIssue?.busy && this.serviceIssue?.code!==issue?.code)this.setIssue(issue);
    })();
    try {await this.checking;} finally {this.checking=null;}
  }
  async repairService(){
    if(this.job || !this.serviceIssue?.repairable || this.serviceIssue.busy)return;
    this.setIssue({...this.serviceIssue,busy:true,title:'Восстанавливаем…',message:'Подтверди запрос Windows.'});
    // Recheck before prompting: the service may already have been repaired externally.
    let issue=await this.probe().catch(()=>problem(-1));
    if(issue?.repairable){
      const code=await this.repair(this.resources).catch(()=>1);
      this.log({component:'voice',event:'repair-result',code});
      issue=await this.probe().catch(()=>problem(-1));
      if(issue?.repairable)issue={...issue,message:repairMessage(code)};
    }
    this.lastCheck=Date.now();
    this.setIssue(issue);
  }
  startFailed(error){
    const code=Number.isInteger(error.code)?error.code:-1;
    this.log({component:'voice',event:'service-start-failed',code});
    if([1060,2,3,5,1058,1072,577].includes(code)){
      this.lastCheck=Date.now();
      this.setIssue(problem(code));
      this.finish();
      return;
    }
    this.finish(code===1056?'Ждём завершения прошлого звонка…':
      code===-1?'Служба не ответила. Повторяем…':'Ошибка запуска службы ('+code+'). Повторяем…');
  }
  // Arm once per connected session. Never elevate or start a service until Discord needs UDP.
  watch(credentials) {
    this.credentials=credentials;
    if(this.watcher)return;
    const inspect=async()=>{
      if(this.watcher!==w||this.job||w.pending||Date.now()<this.retryAt)return;
      w.pending=true;
      try{
        // Never run sc.exe at the Discord log polling rate. Recheck a failed
        // installation more often so an external fix also takes effect.
        const blocked=()=>this.watcher!==w||this.job||this.serviceIssue||this.checking;
        if(!this.lastCheck || Date.now()-this.lastCheck>=(this.serviceIssue?15000:300000))
          await this.checkService();
        if(blocked())return;
        const ep=await readRecent(this.file,w.cursor).catch(()=>null);
        if(blocked())return;
        if(!ep || Date.now()-ep.activity>18500){
          this.failures=0;this.update('idle');return;
        }
        await this.checkService(10000);
        if(blocked())return;
        const opts=this.credentials();
        if(!opts || !opts.password || ep.ip===opts.server.host)return;
        this.enable(opts);
      }catch{if(this.watcher===w)this.finish('Проверь голосовой модуль.');}
      finally{
        w.pending=false;
      }
    };
    const w=this.watcher={cursor:{}};
    this.update('idle');
    w.timer=setInterval(inspect,240);
    void inspect();
  }
  stop(){
    if(this.watcher)clearInterval(this.watcher.timer);
    this.watcher=null;this.credentials=null;this.retryAt=0;this.failures=0;
    this.finish();
  }
  finish(message=''){
    if(message && this.watcher)this.retryAt=Date.now()+Math.min(30000,1800*Math.pow(2,Math.min(this.failures++,5)));
    const j=this.job;this.job=null;
    if(j){
      clearTimeout(j.timeout); clearInterval(j.timer); clearTimeout(j.routeTimer);
      j.server?.close(); j.pipe?.destroy();
      j.stream?.end();j.client?.end();j.client?.destroy();
    }
    this.update(message?'error':this.watcher?'idle':'off',message);
  }
  enable({server,hostKey,password}) {
    if(this.job)return;
    if(!password || !hostKey) throw new Error('Сначала подключи прокси.');
    let relay;
    try{
      relay=fs.readFileSync(path.join(__dirname,'voice-relay.py')).toString('base64');
    }catch{throw new Error('Проверь файлы голосового модуля.');}
    const j=this.job={relay,client:new Client(),remote:server.host,rx:0,tx:0};
    const active=()=>this.job===j;
    const fail=msg=>{if(active())this.finish(msg);};
    this.update('starting','Соединяемся с VPS…');
    j.timeout=setTimeout(()=>fail('VPS не ответил.'),22000);
    j.client.on('error',()=>fail('Не удалось подключить голос к VPS.'));
    j.client.on('close',()=>fail('Связь с VPS потеряна.'));
    j.client.once('ready',()=>{
      if(!active())return;
      j.client.setNoDelay(true);
      clearTimeout(j.timeout);
      this.update('starting','Подключаем адаптер…');
      j.timeout=setTimeout(()=>fail('Проверь службу голоса.'),18000);
      const name='CompanionVoice-'+crypto.randomBytes(24).toString('hex');
      j.server=net.createServer(pipe=>{
        if(!active()||j.pipe){pipe.destroy();return;}
        j.pipe=pipe;j.server.close();j.server=null;
        pipe.on('error',()=>fail('Соединение с адаптером потеряно.'));
        pipe.on('close',()=>fail('Голосовой адаптер закрыт.'));
        framed(pipe,true,(n,d)=>{
          if(!active())return;
          if(n===65535)return fail('Адаптер: этап '+d[2]+', код '+d.readUInt32BE(3));
          if(n===0){
            if(j.timer)return;
            clearTimeout(j.timeout);
            this.update('waiting','Ждём голосового канала');
            j.timer=setInterval(()=>this.poll(j),480);
            void this.poll(j); return;
          }
          if(n===65534){
            if(j.target){j.routed=true;this.update('ready','Ждём ответа Discord');}
            return;
          }
          if(j.routed && j.stream?.writable && j.stream.writableLength<24576){
            if(++j.tx===1)this.log({component:'voice',event:'first-outbound'});
            j.stream.write(d);
          }
        },()=>fail('Ошибка данных адаптера.'));
      });
      j.server.on('error',()=>fail('Не удалось создать канал адаптера.'));
      j.server.listen('\\\\.\\pipe\\'+name,()=>{
        if(!active())return;
        requestHelper(name,err=>{if(err&&active()&&!j.pipe)this.startFailed(err);});
      });
    });
    try {
      j.client.connect({host:server.host,port:server.port,username:server.username,password,hostHash:'sha256',
        hostVerifier:key=>key===hostKey,readyTimeout:18000,keepaliveInterval:15000,keepaliveCountMax:3,tryKeyboard:false});
    }catch {fail('Проверь подключение к VPS.');}
  }
  async poll(j){
    if(j!==this.job||j.polling)return;
    j.polling=true;
    const seen=await readRecent(this.file,this.watcher?.cursor).catch(()=>null);
    j.polling=false;
    if(j!==this.job)return;
    if(!seen && j.lastPacket && Date.now()-j.lastPacket<6500)return;
    const ep=seen&&seen.ip!==j.remote?seen:null;
    const key=ep?ep.ip+':'+ep.port:null;
    if(key && key===j.target){
      if(j.routed && ep.ping!==null && j.rx>0)this.update('ready','На связи',ep.ping);
      return;
    }
    if(!key && !j.target){this.finish();return;}
    j.target=key;
    j.routed=false;j.rx=j.tx=0;j.lastPacket=0;
    clearTimeout(j.routeTimer);
    const prior=j.stream;j.stream=null;
    if(prior){prior.end();j.pipe.write(ZERO);}
    if(!ep){this.finish();return;}
    this.update('starting','Подключаем голос…');
    const current=()=>this.job===j && j.target===key;
    const fail=msg=>{if(current())this.finish(msg);};
    const cmd='exec python3 -I -B -u -c "import base64;exec(base64.b64decode(\x27'+j.relay+'\x27))" '+ep.ip+' '+ep.port;
    j.routeTimer=setTimeout(()=>fail('Нет ответа от модуля VPS.'),12000);
    j.client.exec(cmd,{pty:false},(err,stream)=>{
      if(!current()){stream?.end();return;}
      if(err)return fail('VPS не запустил передачу голоса.');
      j.stream=stream;
      stream.stderr.resume();
      stream.on('error',()=>{if(j.stream===stream)fail('Ошибка передачи голоса.');});
      stream.on('close',()=>{if(j.stream===stream)fail('VPS закрыл голосовой канал.');});
      framed(stream,false,(n,data)=>{
        if(!current()||j.stream!==stream)return;
        if(!n){
          clearTimeout(j.routeTimer);
          const target=Buffer.alloc(8);target.set(ep.ip.split('.').map(Number),2);target.writeUInt16BE(ep.port,6);
          j.pipe.write(target);return;
        }
        if(!j.routed||!j.pipe.writable||j.pipe.writableLength>24576)return;
        if(++j.rx===1){this.failures=0;this.retryAt=0;this.log({component:'voice',event:'first-inbound'});this.update('ready','Есть ответ Discord');}
        j.lastPacket=Date.now();
        j.pipe.write(data);
      },()=>fail('VPS вернул неверный формат данных.'));
    });
  }
}
module.exports={Voice,recent,readRecent,framed};
