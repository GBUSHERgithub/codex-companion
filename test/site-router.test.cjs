'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {SiteRouter,downloadPac}=require('../src/site-router.cjs');
const {defaults}=require('../src/site-rules.cjs');
const base='https://wp.example.test/auto.pac';
const original='function FindProxyForURL(url, host) { return "PROXY internal.test:8080"; }';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cc-sites-'));
  const prefs={url:base,exists:true,manual:false,managed:false};
  const connection={main:true,ai:true,cisco:'connected',disconnected:false};
  const observers=[],writes=[],logs=[];
  const win={
    read:async()=>({...prefs}),
    async replace(expected,url,exists=true){
      if(expected!==prefs.url)return false;
      if(url.startsWith('http://127.0.0.1:')){
        assert(observers.some(w=>w.url===url&&!w.stopped));
        assert(JSON.parse(fs.readFileSync(path.join(dir,'site-pac-restore.json'))).urls.includes(url));
      }
      writes.push(url); prefs.url=url; prefs.exists=exists;
      return true;
    },
    async watch(url,previous,exists){
      assert.equal(previous,base);
      assert(exists);
      const observer={url,stopped:false,stop(){this.stopped=true;},onExit(cb){this.fail=cb;}};
      observers.push(observer);return observer;
    }
  };
  const options={dir,ports:{main:18899,ai:18900},os:win,connection:()=>connection,changed(){},log:e=>logs.push(e),interval:0,
    fetchPac:async url=>{assert.equal(url,base);return original;}};
  const app=new SiteRouter(options);app.start();
  t.after(async()=>{await app.stop();fs.rmSync(dir,{recursive:true,force:true});});
  return {dir,prefs,connection,observers,writes,logs,win,app,options};
}

const on=()=>({rules:defaults(),enabled:true});
function get(url,headers={}){
  return new Promise((resolve,reject)=>{
    http.get(url,{headers,agent:false},r=>{
      let body='';r.on('data',d=>{body+=d;});r.on('end',()=>resolve({status:r.statusCode,body,type:r.headers['content-type']}));
    }).on('error',reject);
  });
}
test('SiteRouter keeps old PAC, stages before changing Windows and isolates the local PAC endpoint', async t=>{
  const {dir,app,observers,writes,prefs,logs}=fixture(t);
  assert.equal(app.snapshot().enabled,false);
  assert.equal(writes.length,0);
  assert.equal(app.check({input:'https://chatgpt.com/?secret=ignored',rules:defaults()}).route,'ai');
  const result=await app.save(on());
  assert(result.sites.active);
  assert.equal(result.sites.count,9);
  assert(!JSON.stringify(result).includes(base));
  const first=prefs.url;
  const response=await get(first);
  assert.equal(response.status,200);
  assert(response.body.startsWith(original));
  assert.match(response.type,/proxy-autoconfig/);
  assert.match(response.body,/127\.0\.0\.1:18899/);
  assert.match(response.body,/127\.0\.0\.1:18900/);
  assert.equal((await get(first,{Host:'example.test'})).status,404);
  assert.equal((await get(first+'wrong')).status,404);
  await app.refresh(true);assert.equal(writes.length,1);
  const settings=on();settings.rules.custom.push({host:'https://example.test/x?secret=private',route:'ai'});
  const saved=await app.save(settings);
  assert.equal(saved.rules.custom[0].host,'example.test');
  assert.notEqual(first,prefs.url);
  assert(observers[0].stopped);
  assert(!fs.readFileSync(app.file,'utf8').includes('private'));
  assert(!JSON.stringify(logs).includes('example.test'));
  await app.save({...settings,enabled:false});
  assert.equal(prefs.url,base);
  assert(observers[1].stopped);
  assert.deepEqual(fs.readdirSync(dir),['site-routes.json']);
});
test('one offline VPS never sends its sites to the other, full disconnect restores previous settings',async t=>{
  const {app,prefs,connection,options}=fixture(t);
  await app.save(on());
  const initial=prefs.url;
  connection.main=false;
  assert.match((await app.refresh()).sites.waiting,/Основной/);
  assert.equal(prefs.url,initial);
  connection.ai=false;connection.disconnected=true;
  assert.equal((await app.refresh()).sites.active,false);
  assert.equal(prefs.url,base);
  connection.ai=true;connection.disconnected=false;
  await app.refresh();
  assert.notEqual(prefs.url,base);
  await app.stop();
  assert.equal(prefs.url,base);
  const reload=new SiteRouter(options);
  assert(reload.enabled);
  await reload.refresh();
  assert(reload.active);
  await reload.stop();
  assert.equal(prefs.url,base);
});
test('foreign settings, manual proxy, restricted settings and missing originals are left intact',async t=>{
  const {app,prefs,writes}=fixture(t);
  for (const field of ['manual','managed']){
    prefs[field]=true;
    assert.equal((await app.save(on())).sites.active,false);prefs[field]=false;
  }
  prefs.url='';prefs.exists=false;
  assert.equal((await app.save(on())).sites.active,false);
  assert.equal(writes.length,0);
  prefs.url=base;prefs.exists=true;
  await app.save(on());
  prefs.url='https://other.test/changed.pac';
  const {sites}=await app.refresh();
  assert.equal(sites.enabled,false);
  assert.match(sites.error,/другой программой/);
  await app.stop();
  assert.equal(prefs.url,'https://other.test/changed.pac');
  assert.equal(writes.length,1);
});
test('bad first PAC is rejected; a later network outage keeps validated Windows rules',async t=>{
  const {app,prefs,writes,options,connection}=fixture(t);
  app.fetchPac=async()=>'<html>Error</html>';
  const {sites}=await app.save(on());
  assert(!sites.active && sites.enabled && sites.error);
  assert.equal(writes.length,0);
  app.fetchPac=options.fetchPac;
  assert((await app.refresh()).sites.active);
  const live=prefs.url;
  connection.cisco='disconnected';
  app.fetchPac=async()=>{throw Error('bad network');};
  const retry=await app.refresh(true);
  assert(retry.sites.active && retry.sites.cached && !retry.sites.error);
  assert.equal(prefs.url,live);
  assert((await get(live)).body.startsWith(original));
  for(const url of ['file:///oops','http://127.0.0.1:1/','http://u:p@external.test/pac'])await assert.rejects(downloadPac(url));
});
test('startup crash recovery compares the previous and current URLs before making a change',async t=>{
  const {app,prefs,options,writes}=fixture(t);
  const expected='http://127.0.0.1:34567/'+'9'.repeat(32)+'/proxy.pac';
  for (const current of [expected,'https://other.test/proxy.pac']){
    prefs.url=current;
    fs.writeFileSync(app.backup,JSON.stringify({previous:base,exists:true,urls:[expected]}));
    const loaded=new SiteRouter(options);
    await loaded.refresh();
    assert.equal(prefs.url,current===expected?base:current);
    assert(!fs.existsSync(app.backup));
    await loaded.stop();
  }
  assert.equal(writes.length,1);
});
test('a failed observer blocks activation or restores the original after unexpected exit',async t=>{
  const {app,prefs,win,observers,writes}=fixture(t);
  const watch=win.watch;
  win.watch=async()=>{throw Error('watch failed')};
  assert(!(await app.save(on())).sites.active);
  assert.equal(writes.length,0);
  win.watch=watch;
  await app.save(on());observers.at(-1).fail();
  await sleep(60);
  assert.equal(prefs.url,base);
  assert(!app.snapshot().active);
});
test('save and shutdown during verification never leave stale PAC settings',async t=>{
  const {app,prefs,win}=fixture(t);
  const replace=win.replace;
  win.replace=async(...args)=>{
    const result=await replace(...args);
    if(args[1]!==base)throw Error('ambiguous write');
    return result;
  };
  assert(!(await app.save(on())).sites.active);
  assert.equal(prefs.url,base);
  win.replace=replace;
  let release;
  app.fetchPac=async()=>new Promise(resolve=>{ release=()=>resolve(original); });
  const save=app.save(on());
  await sleep(10);
  await assert.rejects(app.save(on()),/применения/);
  const stopping=app.stop();release();
  await Promise.all([save,stopping]);
  assert.equal(prefs.url,base);
});

test('an ambiguous swap keeps both PAC endpoints and both guards until rollback is confirmed',async t=>{
  const {app,win,prefs,observers}=fixture(t);
  await app.save(on());
  const first=prefs.url;
  const replace=win.replace, read=win.read;
  win.replace=async(...args)=>{
    await replace(...args);
    win.read=async()=>{throw Error('read timeout');};
    throw Error('write timeout');
  };
  const change=on();
  change.rules.groups.youtube='ai';
  const result=await app.save(change);
  assert(result.sites.error);
  assert.notEqual(first,prefs.url);
  assert.equal((await get(first)).status,200);
  assert.equal((await get(prefs.url)).status,200);
  assert(observers.every(o=>!o.stopped));
  assert.equal(JSON.parse(fs.readFileSync(app.backup)).urls.length,2);
  win.read=read;win.replace=replace;
  await app.stop();
  assert.equal(prefs.url,base);
  assert(observers.every(o=>o.stopped));
});

test('first-run request activates the browser defaults only once and never overwrites an off switch',async t=>{
  const {options,app}=fixture(t);
  const first=new SiteRouter(options);
  first.start(true);
  assert.equal(first.enabled,true);
  assert.equal(first.snapshot().count,9);
  await first.stop();
  await app.save({enabled:false,rules:defaults()});
  const next=new SiteRouter(options);
  next.start(true);
  assert(!next.enabled);
  await next.stop();
});

test('Copilot uses the saved browser route and stops if Windows or its assigned VPS is unavailable',async t=>{
  const {app,connection,prefs}=fixture(t);
  assert(!await app.prepareCopilot());
  const settings=on();
  delete settings.rules.groups.copilot;
  await app.save(settings);
  assert.equal(app.snapshot().copilot,'ai');
  assert(await app.prepareCopilot());
  connection.ai=false;
  assert(!await app.prepareCopilot());
  settings.rules.groups.copilot='main';
  await app.save(settings);
  assert.equal(app.snapshot().copilot,'main');
  assert(await app.prepareCopilot());
  settings.rules.custom.push({host:'copilot.com',route:'ai'});
  await app.save(settings);
  assert.equal(app.snapshot().copilot,'ai');
  assert(!await app.prepareCopilot());
  connection.ai=true;
  prefs.url='https://other.test/changed.pac';
  assert(!await app.prepareCopilot());
  assert.equal(prefs.url,'https://other.test/changed.pac');
});

test('Cisco shortcut sequence keeps both routes, survives delayed Windows reset and fetches fresh rules when back',async t=>{
  const {app,connection,prefs,logs,writes,observers}=fixture(t);
  const config=on();
  config.rules.custom.push({host:'custom.example',route:'ai'});
  await app.save(config);
  const sitePrefs=fs.readFileSync(app.file);
  const first=prefs.url;
  let calls=0;
  app.fetchPac=async()=>{calls++;throw Error('offline');};
  for(const cisco of ['checking','disconnecting','disconnected']){
    connection.cisco=cisco;
    const {sites}=await app.refresh();
    assert(sites.active&&sites.enabled&&sites.cached&&!sites.error);
    assert.equal(prefs.url,first);
  }
  assert.equal(calls,0);
  assert.equal(writes.length,1);
  prefs.url=base;
  const reset=await app.refresh();
  assert(reset.sites.active && reset.sites.enabled && !reset.sites.error);
  assert(observers[0].stopped);
  assert.notEqual(prefs.url,first);
  const body=(await get(prefs.url)).body;
  assert(body.startsWith(original));
  assert.match(body,/"custom\.example":"ai"/);
  assert.match(body,/"youtube\.com":"main"/);
  assert.match(body,/"chatgpt\.com":"ai"/);
  assert.equal(calls,0);
  const before=prefs.url;
  await app.refresh(true);
  assert.equal(calls,1);
  assert.equal(prefs.url,before);
  connection.cisco='connected';
  const updated=original.replace('internal.test','new-office.test');
  app.fetchPac=async()=>updated;
  const back=await app.refresh();
  assert(back.sites.active && !back.sites.cached && !back.sites.error);
  assert((await get(prefs.url)).body.startsWith(updated));
  assert.deepEqual(sitePrefs,fs.readFileSync(app.file));
  assert(!logs.some(e=>e.event==='failed'));
  assert(logs.some(e=>e.event==='fallback'));
  await app.stop();
  assert.equal(prefs.url,base);
});

test('an offline restart reuses only the protected copy for this exact PAC URL',async t=>{
  const {app,options,prefs,connection,logs}=fixture(t);
  // Synthetic storage. Production uses Electron safeStorage.
  const secrets=new Map();
  const safeStorage={
    isEncryptionAvailable:()=>true,
    encryptString(value){const b=Buffer.from('opaque-'+secrets.size);secrets.set(b.toString(),value);return b;},
    decryptString(b){return secrets.get(b.toString());}
  };
  const create=overrides=>new SiteRouter({...options,safeStorage,...overrides});
  const online=create({});
  await online.save(on());
  await online.stop();
  const file=online.cache.file;
  assert(fs.existsSync(file));
  const saved=fs.readFileSync(file,'utf8');
  assert(!saved.includes('internal.test')&&!saved.includes(base));
  connection.cisco='disconnected';
  let attempts=0;
  const offline={fetchPac:async()=>{attempts++;throw Error('unavailable');}};
  const cold=create(offline);
  try{
    const {sites}=await cold.refresh();
    assert(sites.active&&sites.cached&&!sites.error);
    assert.equal(attempts,0);
    assert((await get(prefs.url)).body.startsWith(original));
    assert(!JSON.stringify(cold.read()).includes('internal.test'));
    const config=on();config.rules.groups.youtube='ai';
    assert((await cold.save(config)).sites.active);
    assert.match((await get(prefs.url)).body,/"youtube\.com":"ai"/);
    assert.equal(attempts,0);
    cold.fetchPac=async()=>'<html>Bad gateway</html>';
    await cold.refresh(true);
    assert.equal(fs.readFileSync(file,'utf8'),saved);
    assert((await get(prefs.url)).body.startsWith(original));
  }finally{await cold.stop();}
  assert.equal(prefs.url,base);
  const other='https://other.test/company.pac';
  prefs.url=other;
  const changed=create(offline);
  const result=await changed.refresh();
  assert(!result.sites.active&&result.sites.error);
  assert.equal(prefs.url,other);
  await changed.stop();
  prefs.url=base;
  fs.writeFileSync(file,'invalid');
  const broken=create(offline);
  assert(!(await broken.refresh()).sites.active);
  assert.equal(prefs.url,base);
  await broken.stop();
  assert(!JSON.stringify(logs).includes('internal.test'));
  assert(!app.enabled);
});

test('direct LAN needs explicit confirmation, restores both missing and empty URL and leaves WPAD alone',async t=>{
  const {app,connection,prefs,win,observers}=fixture(t);
  const watch=win.watch;
  win.watch=async (url,previous,exists)=>{
    if(previous)return watch(url,previous,exists);
    const observer={url,stopped:false,stop(){this.stopped=true;},onExit(cb){this.fail=cb;}};
    observers.push(observer);return observer;
  };
  await app.save(on());
  connection.cisco='disconnected';
  Object.assign(prefs,{direct:true,exists:false,url:''});
  const offline=await app.refresh();
  assert(offline.sites.active&&!offline.sites.error);
  let body=(await get(prefs.url)).body;
  assert.match(body,/"chatgpt\.com":"ai"/);
  assert.match(body,/"youtube\.com":"main"/);
  assert.match(body,/return "DIRECT"/);
  assert(!body.includes('internal.test'));
  connection.cisco='connected';
  Object.assign(prefs,{url:base,exists:true,direct:false});
  await app.refresh();
  assert((await get(prefs.url)).body.startsWith(original));
  await app.save({...on(),enabled:false});
  assert.equal(prefs.url,base);
  connection.cisco='disconnected';
  for(const exists of [false,true]){
    Object.assign(prefs,{direct:true,exists,url:''});
    assert((await app.save(on())).sites.active);
    await app.save({...on(),enabled:false});
    assert.equal(prefs.url,'');
    assert.equal(prefs.exists,exists);
  }
  prefs.direct=false;
  const blocked=await app.save(on());
  assert(!blocked.sites.active && blocked.sites.waiting);
  assert.equal(prefs.url,'');
});

test('a Cisco reset racing a rule edit retries without overwriting a different PAC',async t=>{
  const {app,connection,prefs,win,observers}=fixture(t);
  await app.save(on());
  const replace=win.replace;
  let reset=true;
  win.replace=async (...args)=>{
    if(reset){
      reset=false;
      connection.cisco='disconnected';
      prefs.url=base;
      return false;
    }
    return replace(...args);
  };
  const edit=on();
  edit.rules.groups.youtube='ai';
  await app.save(edit);
  assert(app.enabled);
  assert(observers.every(o=>o.stopped));
  await app.refresh();
  assert(app.snapshot().active);
  assert.match((await get(prefs.url)).body,/"youtube\.com":"ai"/);
  const external='https://foreign.test/independent.pac';
  connection.cisco='connected';
  prefs.url=external;
  const result=await app.refresh();
  assert(!result.sites.active&&!result.sites.enabled);
  assert.equal(prefs.url,external);
});

test('failed refresh after Cisco changes mid-download leaves the existing route in place',async t=>{
  const {app,prefs,connection,logs}=fixture(t);
  await app.save(on());
  const active=prefs.url;
  app.fetchPac=async()=>{connection.cisco='disconnected';throw Error('offline');};
  await app.refresh(true);
  assert.equal(active,prefs.url);
  assert(app.snapshot().active);
  await app.refresh();
  assert.equal(active,prefs.url);
  assert(app.snapshot().cached);
  assert(!logs.some(e=>e.event==='failed'));
});
