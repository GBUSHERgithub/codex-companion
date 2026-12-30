'use strict';
const fs=require('fs'),path=require('path'),assert=require('node:assert/strict'),cp=require('child_process');
const base=__dirname,src=process.env.DEMO_ASAR||path.join(base,'..');
if(!process.versions.electron){
 const folder=fs.mkdtempSync(path.join(base,'run-'));
 const env={...process.env,DEMO_TEST_DIR:folder};delete env.ELECTRON_RUN_AS_NODE;
 const exe=path.join(base,'../pack/runtime/electron.exe');
 const p=cp.spawnSync(exe,[__filename,'--user-data-dir='+folder,'--disable-background-networking','--disable-component-update','--no-first-run'],{env,windowsHide:true,timeout:52000,encoding:'utf8'});
 console.log(fs.existsSync(path.join(folder,'results.txt'))?fs.readFileSync(path.join(folder,'results.txt'),'utf8'):p.status);
 if(p.status!==0){console.error(p.stderr?.slice(-1200),p.error);process.exitCode=1}
}else{
 const tmp=process.env.DEMO_TEST_DIR,report=m=>fs.appendFileSync(path.join(tmp,'results.txt'),m+'\n');
 const {app,BrowserWindow,ipcMain,Menu,screen,nativeImage,session}=require('electron');
 const v=path.join(tmp,'qa');fs.mkdirSync(v);
 for(const k of ['appData','userData','sessionData','logs','crashDumps','temp'])app.setPath(k,v);
 app.setAppUserModelId=()=>{};app.getVersion=()=>JSON.parse(fs.readFileSync(path.join(src,'package.json'))).version;
 const die=e=>{report(e.stack||e);app.exit(2)};
 process.on('unhandledRejection',die);process.on('uncaughtException',die);
 const screens={},wins={},sleep=ms=>new Promise(r=>setTimeout(r,ms));
 const shots=path.join(base,'shots');fs.mkdirSync(shots,{recursive:true});
 const never=()=>{throw Error('Unauthorized OS interaction')};
 const profile=path.join(tmp,'TEST.companion');
 const electron={app,BrowserWindow,ipcMain,Menu,screen,nativeImage,session,Tray:class{setToolTip(){}on(){}setContextMenu(){}},shell:{openExternal:never},dialog:{showSaveDialog:async()=>({filePath:profile}),showOpenDialog:async()=>({filePaths:[profile]}),showMessageBox:never,showErrorBox:never},clipboard:{writeText:never}};
 app.on('browser-window-created',(_,w)=>{w.show=w.showInactive=w.focus=()=>{};w.on('show',never);w.webContents.on('preload-error',(_,x,e)=>die(e))});
 const run=(str,r='main')=>screens[r].executeJavaScript(str,true);
 const sizeCheck=async r=>run(`({width:innerWidth,height:innerHeight,overflow:document.body.scrollWidth-innerWidth,bottom:document.body.scrollHeight-innerHeight,canvas:document.querySelector('.canvas')?.scrollHeight,clip:Array.from(document.querySelectorAll('button,.grid-row,.between,.quick,.block,.canvas,.row,.hero-copy,.actions,.frame,.splash,.gauges,.field,.controls')).filter(t=>t.scrollWidth>t.clientWidth+4).map(e=>e.className).slice(0,6)})`,r);
 const shot=async(n,r='main')=>{
   await sleep(350);
   const web=screens[r];if(!web)throw Error('No window '+r);
   const dims=await sizeCheck(r);report(n+' '+JSON.stringify(dims));
   await web.capturePage(undefined,{stayHidden:true,stayAwake:true});await sleep(90);
   const img=await web.capturePage(undefined,{stayHidden:true,stayAwake:true});assert(!img.isEmpty());
   fs.writeFileSync(path.join(shots,n+'.png'),img.toPNG());
 };
 const click=async(sel,r='main')=>{
   const exists=await run(`!!document.querySelector(${JSON.stringify(sel)})`,r);
   if(!exists)throw Error('Missing '+sel+' '+await run('document.querySelector("#toasts")?.textContent',r));
   await run(`document.querySelector(${JSON.stringify(sel)}).click()`,r);await sleep(125);
 };
 const hit=(k,v,r)=>click(`[data-do="${k}"]${v!=null?`[data-v="${v}"]`:''}`,r);
 app.on('web-contents-created',(_,web)=>{
  web.on('console-message',(_e,a)=>{if(a.level==='error')report('Error '+a.message)});
  web.once('did-finish-load',async()=>{
   const role=new URL(web.getURL()).searchParams.get('role');screens[role]=web;wins[role]=BrowserWindow.fromWebContents(web);
   web.setBackgroundThrottling(false);
   if(role!=='main')return;
   await sleep(410);await shot('welcome');
   await hit('step','1');await shot('modes');await hit('step','2');await sleep(340);await shot('wizard');
   await hit('step','3');await shot('finish');await hit('step','4');await shot('overview');
   await hit('go','apps');await shot('apps');await hit('library');await shot('library');
   await hit('web');await run(`document.querySelector('input[name=name]').value='Инструменты';document.querySelector('input[name=domain]').value='https://docs.example.org/abc';document.querySelector('form').requestSubmit()`);await sleep(220);
   assert.equal(await run("document.querySelectorAll('.app-row').length"),5);
   await hit('edit','vscode');await shot('edit');await hit('move','1');await hit('cancel');await hit('frame','mini');await sleep(400);await shot('mini','mini');
   await hit('go','sites');await run(`document.querySelector('input[name=value]').value='music.youtube.com';document.querySelector('form').requestSubmit()`);await sleep(90);
   assert.equal(await run(`document.querySelector('#result .badge').textContent`),'Основной');await shot('sites');
   await hit('go','servers');await shot('servers');await hit('server','ai');await shot('server-dialog');await hit('cancel');
   await hit('export');await hit('export-ok');assert(fs.existsSync(profile));await hit('import');await shot('import');
   await hit('import-ok');await sleep(240);assert.equal(await run("window.demo.call('state').then(v=>v.apps.length)"),5);
   await hit('go','health');await shot('health');await hit('go','prefs');await shot('prefs');
   await hit('pref','widget');await sleep(260);await shot('widget','widget');await hit('expand',null,'widget');await shot('expanded','widget');
   await hit('scenarios');await shot('scenarios');await hit('fault','ai');await hit('go','overview');await shot('fault');await hit('restore');await hit('theme');await shot('light');await hit('go','about');await shot('about');
   wins.main.setSize(880,590);await sleep(120);await hit('go','apps');await shot('narrow');
   await hit('go','prefs');await hit('reset');await hit('reset-ok');await shot('smallwelcome');
   const d=await run("window.demo.call('state').then(v=>({step:v.step,count:v.apps.length,discovered:v.catalog.filter(a=>a.path).length}))");
   assert.equal(d.step,0);assert.equal(d.count,4);report('PASS '+JSON.stringify(d));app.exit(0);
  });
 });
 const Module=require('node:module'),file=path.join(src,'src/main.cjs'),owner=new Module(file,module);
 owner.filename=file;owner.paths=Module._nodeModulePaths(path.dirname(file));
 const real=owner.require.bind(owner);
 owner.require=k=>k==='electron'?electron:real(k);
 setTimeout(()=>die(Error('timeout')),46000).unref();
 owner._compile(fs.readFileSync(file,'utf8'),file);
}
