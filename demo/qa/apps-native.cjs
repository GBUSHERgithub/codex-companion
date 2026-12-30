'use strict';

// node demo/qa/apps-native.cjs
// New profile and a uniquely named private WinExe for every run. No existing
// .exe can pass the launch assertion. Never open a user file or a native dialog.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const cp=require('node:child_process');
const {createHash,randomUUID}=require('node:crypto');
const {EventEmitter}=require('node:events');
const src=path.resolve(__dirname,'../src');
const runtime=path.resolve(__dirname,'../pack/runtime/electron.exe');
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function verifyRoot(folder) {
  assert.equal(path.dirname(folder),__dirname);
  assert.match(path.basename(folder),/^native-[a-zA-Z0-9_-]{6}$/);
  assert.equal(fs.realpathSync(folder),folder);
  assert(!fs.lstatSync(folder).isSymbolicLink());
}
function generate(root) {
  verifyRoot(root);
  const id=randomUUID();
  const binary=path.join(root,'Редактор QA & '+id+'.exe');
  const source=path.join(root,'Fixture.cs');
  const marker=path.join(root,'success-'+id);
  const result=path.join(root,'result.json');
  const appData=path.join(root,'test-profile');
  const local=path.join(root,'test-local');
  const temp=path.join(root,'temp');
  const settings=path.join(appData,'Companion Demo');
  const bootstrap=path.join(root,'bootstrap');
  for(const p of [appData,local,temp,settings,bootstrap])fs.mkdirSync(p);
  const env={SystemRoot:process.env.SystemRoot,windir:process.env.SystemRoot,PATH:path.join(process.env.SystemRoot,'System32'),
    USERPROFILE:root,HOME:root,LOCALAPPDATA:local,APPDATA:appData,TEMP:temp,TMP:temp};
  fs.writeFileSync(source,'using System; using System.IO; internal static class Fixture { static void Main(string[] args) {'+
    'if (args.Length != 0) return; File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"success-'+id+'"),"'+id+'"); } }');
  const csc=path.join(env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
  const compiled=cp.spawnSync(csc,['/nologo','/target:winexe','/optimize+','/out:'+binary,
    '/win32icon:'+path.resolve(src,'../assets/icon.ico'),source],
    {shell:false,windowsHide:true,timeout:12000,cwd:root,env,encoding:'utf8'});
  assert.equal(compiled.status,0,compiled.stdout+' '+compiled.stderr);
  const fixture={root,id,binary,marker,result,appData,local,temp,settings,digest:hash(binary)};
  fs.writeFileSync(path.join(bootstrap,'package.json'),JSON.stringify({name:'companion-demo-qa',version:'1.0.0',main:'start.cjs'}));
  fs.writeFileSync(path.join(bootstrap,'start.cjs'),'require('+JSON.stringify(__filename)+').verify('+JSON.stringify(fixture)+')');
  const c=cp.spawnSync(runtime,['--user-data-dir='+settings,'--no-first-run','--disable-background-networking',
    '--disable-component-update','--disable-gpu',bootstrap],
    {cwd:root,env,shell:false,windowsHide:true,encoding:'utf8',timeout:40000});
  if(!fs.existsSync(result))throw Error('Electron exit '+c.status+' / '+String(c.error||c.stderr||'').slice(0,600));
  const report=JSON.parse(fs.readFileSync(result,'utf8'));
  if(report.failure)throw Error(report.failure);
  assert.equal(c.status,0);
  assert.equal(fs.readFileSync(marker,'utf8'),id);
  assert.equal(report.launchCount,1);
  assert.equal(report.confirmations,2);
  assert(report.iconPixels>0 && report.visible===false);
  console.log(JSON.stringify(report));
}
function verify(fixture) {
  const {root,id,binary,marker,result,appData,temp,settings,digest}=fixture;
  verifyRoot(root);
  assert.equal(process.execPath.toLowerCase(),runtime.toLowerCase());
  assert.equal(binary,path.join(root,'Редактор QA & '+id+'.exe'));
  const {app,BrowserWindow,ipcMain,Menu,nativeImage,screen,session}=require('electron');
  const report={launchCount:0,confirmations:0,iconPixels:0,visible:false};
  function finish(error) {
    if(error)report.failure=String(error.stack||error).slice(0,1800);
    fs.writeFileSync(result,JSON.stringify(report));
    app.exit(error?1:0);
  }
  const fail=msg=>finish(new Error(msg));
  process.on('unhandledRejection',finish);
  process.on('uncaughtException',finish);
  setTimeout(()=>fail('Timeout, last step '+report.step),31000).unref();
  for(const [name,dir] of Object.entries({appData,userData:settings,sessionData:settings,logs:temp,crashDumps:temp,temp}))
    app.setPath(name,dir);
  app.setAppUserModelId=()=>{};
  app.setLoginItemSettings=()=>fail('Unexpected login item');
  app.on('browser-window-created',(_e,w)=>{
    w.show=w.showInactive=w.focus=()=>{};
    w.on('show',()=>{report.visible=true;fail('Visible window')});
  });
  let answer=0;
  const dialog={
    showOpenDialog:async (_w,o)=>{
      assert.deepEqual(o.filters[0].extensions,['exe']);
      report.picker=true;
      return {canceled:false,filePaths:[binary]};
    },
    showMessageBox:async(_w,o)=>{
      assert.equal(o.defaultId,0);assert.equal(o.cancelId,0);
      assert(o.detail.includes(binary));
      report.confirmations++;
      return {response:answer};
    },
    showErrorBox:(_title,message)=>fail(message),
    showSaveDialog:async()=>{throw Error('Unexpected save')}
  };
  const electron={app,BrowserWindow,ipcMain,Menu,nativeImage,screen,session,dialog,
    Tray:class extends EventEmitter{setToolTip(){}setContextMenu(){}},
    clipboard:{writeText:()=>fail('Unexpected clipboard')},
    shell:{openExternal:()=>fail('Unexpected external site')}
  };
  const catalog={
    createCatalog:options=>{
      const real=require(path.join(src,'catalog.cjs')).createCatalog({
        ...options,
        execute:async()=>({stdout:JSON.stringify({drives:[root.slice(0,2)],packages:{}})}),
        spawn:(file,args,opts)=>{
          assert.equal(file,binary);assert.equal(hash(file),digest);
          assert.equal(fs.realpathSync(file),binary);
          assert.deepEqual(args,[]);assert.equal(opts.shell,false);
          assert.equal(opts.cwd,root);assert.equal(answer,1);
          assert.equal(++report.launchCount,1);
          return cp.spawn(file,args,opts);
        }
      });
      return {...real,discover:async()=>[],running:async()=>[]};
    }
  };
  app.on('web-contents-created',(_e,web)=>{
    web.on('preload-error',(_e,_file,err)=>finish(err));
    web.once('did-finish-load',async()=>{
      if(new URL(web.getURL()).searchParams.get('role')!=='main')return;
      web.setBackgroundThrottling(false);
      const run=code=>web.executeJavaScript(code,true);
      const waitFor=async(fn,step,ms=4800)=>{
        report.step=step;
        const start=Date.now();
        while(!(await fn())){
          if(Date.now()-start>ms)throw Error('Missing '+step+' / '+await run("document.querySelector('#toasts')?.textContent || ''"));
          await wait(75);
        }
      };
      const element=selector=>'document.querySelector('+JSON.stringify(selector)+')';
      const click=async sel=>{
        await waitFor(()=>run('!!'+element(sel)),sel);
        await run(element(sel)+'.click()');
      };
      assert.equal(app.getPath('userData'),settings);
      await waitFor(()=>run("!!window.demo && document.querySelector('#root').childElementCount>0"),'preload + UI');
      assert.equal(await run("window.demo.call('state').then(x=>x.step)"),0);
      web.send('page','apps');
      await click('[data-do="library"]');
      await click('[data-do="choose"]');
      await waitFor(()=>run('!!'+element('form[data-form="add"]')),'custom app dialog');
      const fileIcon=element('.filedesc img');
      await waitFor(()=>run(fileIcon+'?.naturalWidth>0'),'icon from native binary');
      report.iconPixels=await run(fileIcon+'.naturalWidth');
      await run(element('form[data-form="add"] input[name="name"]')+".value='Редактор QA'");
      await run(element('form[data-form="add"]')+'.requestSubmit()');
      const row='.app-row[data-app^="custom-"]';
      await waitFor(()=>run('!!'+element(row)),'added application');
      const data=await run("window.demo.call('state').then(x=>x.apps.find(a=>a.id.startsWith('custom-')))");
      assert.equal(data.path,binary);assert.equal(data.name,'Редактор QA');
      assert(data.icon.startsWith('data:image/png;base64,'));
      assert(data.pinned);
      assert.equal(fs.existsSync(marker),false);
      const button=row+' [data-do="app"]';
      await click(button);
      await waitFor(()=>report.confirmations===1,'cancelled dialog');
      await wait(200);
      assert(!fs.existsSync(marker));assert.equal(report.launchCount,0);
      answer=1;
      await click(button);
      await waitFor(()=>report.confirmations===2,'approved dialog');
      await waitFor(()=>fs.existsSync(marker) && fs.readFileSync(marker,'utf8')===id,'marker created',8000);
      const saved=JSON.parse(fs.readFileSync(path.join(settings,'demo-v1.json'),'utf8'));
      assert.equal(saved.sources[data.id].path,binary);
      assert.equal(saved.sources[data.id].icon,data.icon);
      assert(!BrowserWindow.getAllWindows().some(w=>w.isVisible()));
      report.step='Native .exe, native icon, real UI, preload and IPC, cancellation and confirmation verified';
      finish();
    });
  });
  const Module=require('node:module');
  const file=path.join(src,'main.cjs');
  const owner=new Module(file,module);
  owner.filename=file;
  const localRequire=Module.createRequire(file);
  owner.require=id=>id==='electron'?electron:id==='./catalog.cjs'?catalog:localRequire(id);
  owner._compile(fs.readFileSync(file,'utf8'),file);
}
module.exports={verify};
if(require.main===module){
  const root=fs.mkdtempSync(path.join(__dirname,'native-'));
  try{generate(root)}finally{
    verifyRoot(root);
    fs.rmSync(root,{force:false,recursive:true,maxRetries:10,retryDelay:180});
  }
}
