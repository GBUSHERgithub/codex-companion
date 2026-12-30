'use strict';

// Run with node, never Electron. Real main/IPC, profile, model and catalog.
// Native dialogs, tray, process enumeration and executable launch are fakes.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const src = path.resolve(__dirname,'../src');
const {createCatalog} = require(path.join(src,'catalog.cjs'));
const EXE = 'C:\\Local QA\\Редактор\\Paper & Pen.exe';
const OTHER = 'C:\\Local QA\\Другой.exe';
const ICON = Buffer.from('fixture-icon').toString('base64');
const tick = () => new Promise(resolve=>setImmediate(resolve));
const noop = () => {};

function profile(t) {
  const root=fs.mkdtempSync(path.join(__dirname,'sandbox-'));
  const home=path.join(root,'Companion Demo');
  const share=path.join(root,'Team.companion');
  const guard=p=>{
    const rel=path.relative(root,path.resolve(p));
    assert(!path.isAbsolute(rel) && !rel.startsWith('..'),'Outside isolated profile');
    return p;
  };
  const files={};
  for(const method of ['existsSync','statSync','readFileSync','writeFileSync','mkdirSync']) {
    files[method]=(p,...rest)=>fs[method](guard(p),...rest);
  }
  files.renameSync=(a,b)=>fs.renameSync(guard(a),guard(b));
  t.after(()=>{
    assert.equal(path.dirname(root),__dirname);
    assert.match(path.basename(root),/^sandbox-[\w-]{6}$/);
    for (const folder of [home,root]) {
      if (!fs.existsSync(folder)) continue;
      assert(!fs.lstatSync(folder).isSymbolicLink());
      for(const file of fs.readdirSync(folder))fs.unlinkSync(guard(path.join(folder,file)));
      fs.rmdirSync(folder);
    }
  });
  return {root,home,share,files};
}

async function boot(sandbox) {
  const {root,home,share,files}=sandbox;
  const mainSource=fs.readFileSync(path.join(src,'main.cjs'),'utf8');
  const windows=[],ipc=new Map(),seen={launched:[],sites:[],messages:[],profile:{},answer:0,choice:EXE};
  const area={x:0,y:0,width:1440,height:900};
  const app=Object.assign(new EventEmitter(),{
    getPath:key=>{assert.equal(key,'appData');return root},
    setPath:(key,value)=>{assert.equal(value,home);seen.profile[key]=value},
    setName:n=>assert.equal(n,'Companion Demo'),
    getVersion:()=> '1.0.0',
    setAppUserModelId:n=>assert.equal(n,'studio.companion.demo'),
    commandLine:{appendSwitch:noop},requestSingleInstanceLock:()=>true,quit:()=>{seen.quit=true},
    whenReady:()=>Promise.resolve(),isReady:()=>true,
    getFileIcon:async()=>({toPNG:()=>Buffer.from(ICON,'base64')})
  });
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      assert(options.webPreferences.sandbox && options.webPreferences.contextIsolation);
      assert.equal(options.webPreferences.nodeIntegration,false);
      this.webContents=Object.assign(new EventEmitter(),{
        id:windows.length+1,mainFrame:{},isLoading:()=>false,send:noop,setWindowOpenHandler:noop
      });
      windows.push(this);
    }
    loadFile(_file,options){this.role=options.query.role;return Promise.resolve()}
    isDestroyed(){return false}
    isMinimized(){return false}
    isVisible(){return !!this.visible}
    show(){this.visible=true}
    hide(){this.visible=false}
    focus(){}
    setAlwaysOnTop(){}
  }
  const dialog={
    showErrorBox:(_title,msg)=>{seen.fatal=msg},
    showOpenDialog:async (_win,o)=>{
      const file=o.filters[0].extensions[0]==='exe'?seen.choice:share;
      return {canceled:!file,filePaths:file?[file]:[]};
    },
    showSaveDialog:async()=>({canceled:false,filePath:share}),
    showMessageBox:async (_win,o)=>{
      seen.messages.push(o);
      if(seen.pending)await seen.pending;
      return {response:seen.answer};
    }
  };
  const electron={app,dialog,BrowserWindow,ipcMain:{handle:(key,fn)=>ipc.set(key,fn)},
    Tray:class extends EventEmitter{setToolTip(){}setContextMenu(){}},
    Menu:{setApplicationMenu:noop,buildFromTemplate:noop},nativeImage:{createFromPath:noop},
    clipboard:{writeText:noop},shell:{openExternal:async url=>seen.sites.push(url)},
    screen:{getPrimaryDisplay:()=>({workArea:area})},
    session:{defaultSession:{setPermissionRequestHandler:noop,setPermissionCheckHandler:noop,
      webRequest:{onBeforeRequest:noop}}}
  };
  const catalog={
    createCatalog:({app,dialog})=>createCatalog({
      app,dialog,env:{SystemRoot:'C:\\Windows',LOCALAPPDATA:'C:\\Demo',APPDATA:'C:\\Demo'},
      io:{
        readdir:async()=>[],
        lstat:async file=>({size:123,isSymbolicLink:()=>false,isFile:()=>[EXE,OTHER].includes(file)}),
        realpath:async file=>file
      },
      execute:async (_file,_args,o)=>({stdout:o.env.COMPANION_DEMO_FILES?'[]':'{"drives":["C:"],"packages":{}}'}),
      spawn:(file,args,options)=>{
        assert([EXE,OTHER].includes(file));
        assert.equal(options.shell,false);
        assert.deepEqual(args,[]);
        seen.launched.push(file);
        const child=Object.assign(new EventEmitter(),{unref:noop});
        queueMicrotask(()=>child.emit('spawn'));
        return child;
      }
    })
  };
  const allow={
    electron,'node:path':path,'node:fs':files,
    './catalog.cjs':catalog,'./model.cjs':require(path.join(src,'model.cjs')),
    './profile.cjs':require(path.join(src,'profile.cjs'))
  };
  vm.runInNewContext(mainSource,{
    __dirname:src,require:k=>{assert(Object.hasOwn(allow,k),'Unmocked dependency '+k);return allow[k]},
    structuredClone,process:{arch:'x64',platform:'win32'},setTimeout:noop,clearTimeout:noop,
    setInterval:()=>({unref:noop}),clearInterval:noop
  },{filename:'main.cjs',timeout:2500});
  await tick();
  assert.equal(seen.fatal,undefined);
  assert.equal(seen.quit,undefined);
  assert.equal(seen.profile.userData,home);
  assert.equal(seen.profile.sessionData,home);
  const event=role=>{
    const sender=windows.find(w=>w.role===role).webContents;
    return {sender,senderFrame:sender.mainFrame};
  };
  const invoke=async(k,d={},e=event('main'))=>structuredClone(await ipc.get('demo')(e,k,structuredClone(d)));
  const call=async(k,d)=>{
    const r=await invoke(k,d);
    assert.equal(r.ok,true,k+' failed '+(r.error||''));
    return r.result;
  };
  return {seen,invoke,call,event};
}

test('IPC selects a local EXE, persists it, confirms real launches and detects changed state',async t=>{
  const sandbox=profile(t);
  const a=await boot(sandbox);
  const initial=await a.call('state');
  assert.equal(initial.version,'1.0.0');
  assert(!initial.apps.some(x=>x.path));
  assert(!(await a.invoke('add',{id:'custom-fake',name:'Test',path:EXE,route:'ai'})).ok);
  const item=await a.call('choose');
  assert.equal(item.path,EXE);
  assert.equal(item.icon,'data:image/png;base64,'+ICON);
  const id=item.id;
  const updated=await a.call('add',{id,name:'Мой редактор',route:'ai',path:OTHER,icon:'injected'});
  const row=updated.apps.find(x=>x.id===id);
  assert.equal(row.path,EXE);
  assert.equal(row.icon,item.icon);
  assert.equal(row.route,'ai');
  assert(row.pinned);
  assert.equal(a.seen.launched.length,0);
  const b=await boot(sandbox);
  assert.deepEqual((await b.call('state')).apps.find(x=>x.id===id),row);
  assert.equal(await b.call('launch',{id,path:OTHER}),false);
  assert.equal(b.seen.launched.length,0);
  assert.equal(b.seen.messages[0].defaultId,0);
  assert.equal(b.seen.messages[0].cancelId,0);
  assert(b.seen.messages[0].detail.includes(EXE));
  b.seen.answer=1;
  assert.equal(await b.call('launch',{id,path:OTHER}),true);
  assert.deepEqual(b.seen.launched,[EXE]);
  let finish;
  b.seen.pending=new Promise(r=>{finish=r});
  const pending=b.invoke('launch',{id});
  await tick();
  await b.call('remove',{id});
  finish();
  assert.equal((await pending).ok,false);
  assert.deepEqual(b.seen.launched,[EXE]);
});

test('IPC exports a clean profile, rejects injected local paths, requires manual relinking after import',async t=>{
  const sandbox=profile(t),a=await boot(sandbox);
  const {id}=await a.call('choose');
  await a.call('add',{id,name:'Редактор',route:'main'});
  assert.equal(await a.call('export'),true);
  const content=fs.readFileSync(sandbox.share,'utf8');
  assert(!/Local QA|\.exe|base64|sources|icon|pinned|userData/.test(content));
  const config=JSON.parse(content);
  const row=config.apps.find(x=>x.id===id);
  assert.deepEqual(row,{id,name:'Редактор',route:'main'});
  await a.call('preview');
  row.path=OTHER;
  fs.writeFileSync(sandbox.share,JSON.stringify(config));
  assert(!(await a.invoke('preview')).ok);
  assert(!(await a.invoke('import')).ok);
  assert.equal((await a.call('state')).apps.find(x=>x.id===id).path,EXE);
  fs.writeFileSync(sandbox.share,content);
  await a.call('preview');
  const imported=await a.call('import',{path:OTHER});
  assert.equal(imported.apps.find(x=>x.id===id).path,'');
  assert(!(await a.invoke('launch',{id,path:OTHER})).ok);
  assert(!a.seen.messages.length && !a.seen.launched.length);
  a.seen.choice=OTHER;
  const choice=await a.call('choose');
  assert(!(await a.invoke('attach',{id,choice:'invalid',path:EXE})).ok);
  const relinked=await a.call('attach',{id,choice:choice.id,path:EXE});
  assert.equal(relinked.apps.find(x=>x.id===id).path,OTHER);
  a.seen.answer=1;
  await a.call('launch',{id});
  assert.deepEqual(a.seen.launched,[OTHER]);
});

test('IPC denies unknown frames and refuses file access from mini, duplicate file and cancelled selection',async t=>{
  const a=await boot(profile(t));
  const e=a.event('main');
  assert(!(await a.invoke('choose',{},{...e,senderFrame:{}})).ok);
  assert(!(await a.invoke('state',{},{...e,sender:{id:999}})).ok);
  await a.call('frame',{name:'mini'});
  for(const command of ['choose','preview','export','import','reset'])
    assert(!(await a.invoke(command,{},a.event('mini'))).ok);
  const item=await a.call('choose');
  await a.call('add',{...item,route:'system'});
  const duplicate=await a.call('choose');
  assert(!(await a.invoke('add',{...duplicate,route:'ai'})).ok);
  a.seen.choice=null;
  assert.equal(await a.call('choose'),null);
  assert(!(await a.invoke('attach',{id:item.id,choice:duplicate.id})).ok);
  assert(!a.seen.launched.length && !a.seen.sites.length);
});
