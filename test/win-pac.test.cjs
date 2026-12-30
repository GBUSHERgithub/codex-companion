'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawn } = require('node:child_process');
const { WindowsPac } = require('../src/win-pac.cjs');
const local = 'http://127.0.0.1:18902/0123456789abcdeffedcba9876543210/proxy.pac';
const original = "https://corp.invalid/Пример.proxy?$a='&secret=private-data";
const empty = {url:'', exists:false, manual:false, managed:false};
const windows = { skip:process.platform !== 'win32', timeout:40000 };

test('Windows PAC command line is static, private request data is never rendered as script', async () => {
  const seen = [];
  const osPac = new WindowsPac({run:async (exe, args, options) => {
    seen.push({exe, args, options});
    const payload = JSON.parse(options.env.COMPANION_PAC_REQUEST);
    return {stdout:JSON.stringify(payload.kind === 'read' ? empty : true)};
  }});
  assert.deepEqual(await osPac.read(),empty);
  assert.equal(await osPac.replace(original,local),true);
  assert.equal(await osPac.replace(local,original),true);
  assert.equal(seen.length,3);
  for (const {exe,args,options} of seen) {
    assert.match(exe,/\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
    assert.equal(options.windowsHide,true);
    assert.deepEqual(args,seen[0].args);
    assert.deepEqual(args.slice(-2),['-Command','-']);
    assert.equal(options.input,seen[0].options.input);
    assert.doesNotMatch([args.join(' '),options.input].join(' '),/private-data|127\.0\.0\.1|ExecutionPolicy|EncodedCommand/i);
    assert.match(options.input,/ProxySettingsPerUser/);
    assert.match(options.input,/ProxyEnable/);
    assert.match(options.input,/InternetSetOptionW/);
    assert.match(options.input,/DeleteValue\('AutoConfigURL'/);
  }
});

test('Windows PAC rejects malformed input and does not forward errors or command output', async () => {
  let calls=0;
  const osPac = new WindowsPac({run:async () => { calls++; throw Error(original); }});
  await assert.rejects(osPac.replace(original + '\r',local));
  await assert.rejects(osPac.replace(local,original,false));
  await assert.rejects(osPac.replace(original,'http://127.0.0.1:70000/pac'));
  await assert.rejects(osPac.replace({},local));
  assert.equal(calls,0);
  const safe=e=>!String(e.stack).includes('private-data');
  await assert.rejects(osPac.replace(original,local),safe);
  await assert.rejects(new WindowsPac({run:async()=>({stdout:original})}).read(),safe);
  await assert.rejects(new WindowsPac({run:async()=>({stdout:'{"url":"a"}'})}).read(),safe);
  await assert.rejects(new WindowsPac({spawn:()=>{throw Error(original);}}).watch(local,original,true),safe);
});

function stub() {
  const child = Object.assign(new EventEmitter(), { stdin:new PassThrough(),stdout:new PassThrough(),
    unref(){ this.unrefed=true; }, kill(){ this.killed=true; this.emit('exit',1); this.emit('close',1); } });
  child.stdin.resume();
  return child;
}
test('A watcher must acknowledge readiness, reports unexpected exits and permits a late subscription',async()=>{
  const child=stub();
  let ready=false, callbacks=0;
  const pending=new WindowsPac({spawn:()=>child}).watch(local,original,true).then(w=>{ready=true;return w;});
  child.stdout.write('REA');
  await Promise.resolve();
  assert.equal(ready,false);
  child.stdout.write('DY\r\n');
  const watcher=await pending;
  assert.equal(child.unrefed,true);
  watcher.onExit(()=>{callbacks++;});
  watcher.onExit(()=>{callbacks++;})();
  child.kill();
  watcher.onExit(()=>{callbacks++;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(callbacks,2);
  watcher.stop();
});
test('An intentional stop is silent and a stalled observer never becomes ready',async()=>{
  const child=stub();
  let calls=0;
  const pending=new WindowsPac({spawn:()=>child}).watch(local,original);
  child.stdout.write('READY\n');
  const watcher=await pending;
  watcher.onExit(()=>calls++);
  watcher.stop();
  watcher.stop();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(child.killed,true);
  assert.equal(calls,0);
  const stalled=stub();
  await assert.rejects(new WindowsPac({spawn:()=>stalled,timeout:20}).watch(local,original));
  assert.equal(stalled.killed,true);
});

// The Windows backend is *removed* before any script reaches a PowerShell
// process. Only a private JSON file is accessible to the test functions.
const simulated = String.raw`
function Get-PacState {
  return ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($env:FAKE_PAC))
}
function Set-PacValue {
  $state = Get-PacState
  $state.url = $request.next
  $state.exists = $request.exists
  [IO.File]::WriteAllText($env:FAKE_PAC,(ConvertTo-Json -InputObject $state -Compress))
  return $true
}
function Initialize-Notify {
  if ($watch) {
    $script:lease = [IO.File]::Open($env:FAKE_PAC+'.lease',[IO.FileMode]::Create,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
  }
}
function Publish-Change { [IO.File]::AppendAllText($env:FAKE_PAC + '.events','1') }
`;
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mini-mock-pac-'));
  const file=path.join(dir,'proxy.json');
  const set=state=>fs.writeFileSync(file,JSON.stringify({...empty,...state}));
  const get=()=>JSON.parse(fs.readFileSync(file,'utf8'));
  const owner=spawn(process.execPath,['-e',"process.stdin.on('end',()=>process.exit());process.stdin.resume()"],
    {windowsHide:true,stdio:['pipe','ignore','ignore']});
  const children=[];
  const staticSpawn=(exe,args,options)=>{
    const request=JSON.parse(options.env.COMPANION_PAC_REQUEST);
    request.owner=owner.pid;
    options.env.COMPANION_PAC_REQUEST=JSON.stringify(request);
    options.env.FAKE_PAC=file;
    const handle=spawn(exe,args,options);
    children.push(handle);
    const end=handle.stdin.end.bind(handle.stdin);
    handle.stdin.end=(input,encoding)=>{
      const storage=request.kind==='watch'?JSON.stringify(simulated).slice(1,-1):simulated;
      const code=input.replace(/# BEGIN WINDOWS BACKEND[\s\S]+?# END WINDOWS BACKEND/,()=>storage)
        .replace('CodexCompanionPacMutation','MockPac'+owner.pid);
      assert.notEqual(code,input);
      assert.doesNotMatch(code,/Registry|WinInet|InternetSetOption|HKCU|HKLM|Add-Type|OpenSubKey|Set-ItemProperty/i);
      return end(code,encoding);
    };
    return handle;
  };
  t.after(async()=>{
    owner.stdin.end();
    await Promise.all([owner,...children].map(child=>{
      if(child.exitCode!==null||child.signalCode!==null)return;
      child.ref();
      if(child!==owner)child.kill();
      return once(child,'exit');
    }));
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const released=()=>{
    try { fs.readFileSync(file+'.lease'); return true; } catch { return false; }
  };
  return {set,get,owner,children,released,osPac:new WindowsPac({spawn:staticSpawn}),
    changes:()=>fs.existsSync(file+'.events')?fs.readFileSync(file+'.events','utf8').length:0};
}

test('PowerShell compares exact URLs, honors manual and policy settings, and preserves missing values', windows,async t=>{
  const {set,get,osPac,changes}=fixture(t);
  set({url:original,exists:true});
  assert.deepEqual(await osPac.read(),{...empty,url:original,exists:true});
  assert.equal(await osPac.replace(original.toLowerCase(),local),false);
  for(const flag of ['manual','managed']){
    set({url:original,exists:true,[flag]:true});
    assert.equal(await osPac.replace(original,local),false);
    assert.equal(get().url,original);
  }
  assert.equal(changes(),0);
  set({});
  assert.equal(await osPac.replace('',local,true,true),false);
  assert.equal(await osPac.replace('',local,true,false),true);
  assert.equal(await osPac.replace(local,'',false),true);
  assert.deepEqual(get(),empty);
  assert.equal(changes(),2);
});

test('Repeated stop releases every PowerShell file lease without waiting for the app to exit', windows,async t=>{
  const {set,get,osPac,children,released,changes}=fixture(t);
  set({url:local,exists:true});
  for(let i=0;i<3;i++){
    const observer=await osPac.watch(local,original,true);
    assert.equal(released(),false);
    const worker=children.at(-1);
    worker.ref();
    const closed=once(worker,'exit');
    observer.stop();
    await closed;
    for(let n=0;n<60&&!released();n++) await new Promise(resolve=>setTimeout(resolve,40));
    assert.equal(released(),true);
  }
  assert.equal(changes(),0);
  assert.equal(get().url,local);
});

for (const scenario of ['restore','keep-external','remove-created','restore-empty']) {
  test('Detached watcher with simulated registry on owner exit: '+scenario,windows,async t=>{
    const {set,get,owner,children,osPac,changes}=fixture(t);
    const previous=['remove-created','restore-empty'].includes(scenario)?'':original;
    const exists=scenario!=='remove-created';
    set({url:previous,exists});
    const watcher=await osPac.watch(local,previous,exists);
    const worker=children[0];
    worker.ref();
    assert.equal(changes(),0);
    assert.equal(await osPac.replace(previous,local,true,exists),true);
    const external='https://outside.invalid/new.pac';
    if(scenario==='keep-external')set({url:external,exists:true});
    const exit=once(worker,'exit');
    owner.stdin.end();
    assert.equal((await exit)[0],0);
    assert.equal(get().url,scenario==='keep-external'?external:previous);
    assert.equal(get().exists,scenario!=='remove-created');
    assert.equal(changes(),scenario==='keep-external'?1:2);
    watcher.stop();
  });
}

// Optional packaged-runtime smoke check. Copy only the Electron binaries,
// never an existing resources/app.asar or any profile, to an isolated folder.
if (process.env.TEST_PAC_ELECTRON) test('Electron exit restores simulated PAC using its own detached runtime',windows,async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'Mini тест PAC '));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:12,retryDelay:100}));
  const src=path.resolve(process.env.TEST_PAC_ELECTRON);
  const exe='Codex Companion.exe';
  const appDir=path.join(dir,'resources','app');
  fs.mkdirSync(appDir,{recursive:true});
  for (const name of fs.readdirSync(src)) {
    if (name===exe || /\.(dll|pak|dat|bin)$/i.test(name)) fs.copyFileSync(path.join(src,name),path.join(dir,name));
  }
  fs.cpSync(path.join(src,'locales'),path.join(dir,'locales'),{recursive:true});
  fs.writeFileSync(path.join(appDir,'package.json'),JSON.stringify({name:'isolated-pac-test',main:'main.cjs',version:'1.0.0'}));
  const moduleText=fs.readFileSync(path.resolve(__dirname,'../src/win-pac.cjs'),'utf8')
    .replace(/# BEGIN WINDOWS BACKEND[\s\S]+?# END WINDOWS BACKEND/,()=>simulated)
    .replace('CodexCompanionPacMutation','MockElectronPac'+process.pid);
  assert.match(moduleText,/FAKE_PAC/);
  assert.doesNotMatch(moduleText,/Registry|WinInet|InternetSetOption|HKCU|HKLM|Add-Type|OpenSubKey|Set-ItemProperty/i);
  fs.writeFileSync(path.join(appDir,'win-pac.cjs'),moduleText);
  const file=path.join(dir,'proxy.json');
  fs.writeFileSync(file,JSON.stringify({...empty,url:original,exists:true}));
  function isolated(local, original) {
    const {app} = require('electron');
    const {WindowsPac} = require('./win-pac.cjs');
    const fs = require('node:fs');
    const dir = require('node:path').dirname(process.env.FAKE_PAC);
    app.setPath('appData',dir);
    app.setPath('userData',dir);
    app.setPath('sessionData',dir);
    app.disableHardwareAcceleration();
    app.whenReady().then(async()=>{
      const api=new WindowsPac({timeout:9000});
      const watcher=await api.watch(local,original,true);
      watcher.onExit(()=>app.exit(4));
      if (!await api.replace(original,local,true)) return app.exit(2);
      if (JSON.parse(fs.readFileSync(process.env.FAKE_PAC,'utf8')).url!==local) return app.exit(3);
      app.exit(0);
    }).catch(()=>app.exit(1));
  }
  fs.writeFileSync(path.join(appDir,'main.cjs'),'('+isolated.toString()+')(...'+JSON.stringify([local,original])+');');
  const env={...process.env,FAKE_PAC:file};
  delete env.ELECTRON_RUN_AS_NODE;
  const child=spawn(path.join(dir,exe),['--disable-background-networking'],{env,cwd:dir,windowsHide:true,stdio:'ignore',timeout:24000});
  assert.equal((await once(child,'exit'))[0],0);
  for(let i=0;i<120;i++){
    if (fs.readFileSync(file+'.events','utf8')==='11') break;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.equal(fs.readFileSync(file+'.events','utf8'),'11');
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).url,original);
});
