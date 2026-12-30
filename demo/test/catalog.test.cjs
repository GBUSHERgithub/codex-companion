'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {createCatalog} = require('../src/catalog.cjs');

const env = {
  SystemRoot:'C:\\Windows', ProgramFiles:'C:\\Programs', 'ProgramFiles(x86)':'C:\\Programs (x86)',
  LOCALAPPDATA:'C:\\Local', APPDATA:'C:\\Roaming', HTTPS_PROXY:'obsolete', http_proxy:'obsolete',
  NODE_OPTIONS:'unused', NODE_PATH:'unused', COMPANION_FOO:'private', ELECTRON_RUN_AS_NODE:'1', CODEX_FOO:'private'
};
const custom = 'custom-00000000-0000-4000-8000-000000000000';
const sample = "C:\\Programs\\Фото и дизайн\\Photo & Paint's (x64).exe";
const code = 'C:\\Local\\Programs\\Microsoft VS Code\\Code.exe';
const assistant = 'C:\\Programs\\WindowsApps\\OpenAI.Codex_x64\\app\\ChatGPT.exe';
const browser = 'C:\\Programs\\Google\\Chrome\\Application\\chrome.exe';
const fakeFiles = [sample,code,browser,assistant,'C:\\Local\\Discord\\app-1.0.10\\Discord.exe',
  'C:\\Local\\Discord\\app-1.0.9\\Discord.exe','C:\\Windows\\System32\\notepad.exe'];

function fixture() {
  const calls = {lookups:[],spawns:[],scripts:[],icons:[],ids:[],selection:[sample],realpath:null,
    files:new Set(fakeFiles),packages:{codex:assistant},drives:['C:'],errors:{}};
  const io = {
    lstat:async file=>{
      calls.lookups.push(file);
      if (!calls.files.has(file)) throw Error('private');
      return {isFile:()=>true,isSymbolicLink:()=>false,size:2000};
    },
    realpath:async file=>calls.realpath || file,
    readdir:async root=>{
      if (root!=='C:\\Local\\Discord') throw Error('not installed');
      return ['app-1.0.9','app-1.0.10','app-test','app-1.0.11'].map(name=>({name,isDirectory:()=>true}));
    }
  };
  const execute = async (program,args,options)=>{
    const text = Buffer.from(args.at(-1),'base64').toString('utf16le');
    calls.scripts.push({program,args,options,text});
    if (calls.errors.execute) throw Error('private');
    if (options.env.COMPANION_DEMO_FILES) return {stdout:JSON.stringify(calls.ids)};
    return {stdout:JSON.stringify({packages:calls.packages,drives:calls.drives})};
  };
  const spawn = (file,args,options)=>{
    calls.spawns.push({file,args,options});
    if (calls.errors.throw) throw Error('private');
    const child = new EventEmitter();
    child.unref=()=>{calls.unref=true};
    queueMicrotask(()=>calls.errors.spawn ? child.emit('error',Error('private')) : child.emit('spawn'));
    return child;
  };
  const app = {getFileIcon:async file=>{
    calls.icons.push(file);
    if (calls.errors.icon) throw Error('private');
    return {toPNG:()=>Buffer.from('png')};
  }};
  const dialog = {showOpenDialog:async (win,options)=>{
    calls.win=win;
    calls.dialog=options;
    if (calls.errors.dialog) throw Error('private');
    return {canceled:calls.selection===null,filePaths:calls.selection};
  }};
  return {calls,...createCatalog({app,dialog,execute,spawn,io,env})};
}

test('Catalog discover picks installed apps and newest complete Discord, no side effects',async()=>{
  const c = fixture();
  const found = await c.discover();
  assert.deepEqual(found.map(x=>x.id),['codex','vscode','discord','chrome','notepad']);
  assert.equal(found[0].path,assistant);
  assert.equal(found[1].path,code);
  assert.match(found[2].path,/1\.0\.10/);
  assert(found.every(e=>e.icon==='data:image/png;base64,cG5n'));
  assert.equal(c.calls.spawns.length,0);
  c.calls.errors.icon=true;
  c.calls.errors.execute=true;
  const restricted=await c.discover();
  assert(!restricted.some(x=>x.id==='codex'));
  assert(restricted.some(x=>x.id==='vscode' && !x.icon));
});

test('Catalog choose uses a native single file dialog and a stable local id, supports cancellation',async()=>{
  const c=fixture();
  const entry=await c.choose('parent');
  assert.match(entry.id,/^custom-[0-9a-f-]{36}$/);
  assert.equal(entry.path,sample);
  assert.equal(entry.name,"Photo & Paint's (x64)");
  assert.equal(c.calls.win,'parent');
  assert.deepEqual(c.calls.dialog.filters[0].extensions,['exe']);
  assert(!c.calls.dialog.properties.includes('multiSelections'));
  c.calls.selection=null;
  assert.equal(await c.choose(),null);
  c.calls.errors.dialog=true;
  await assert.rejects(c.choose(),/окно выбора/);
  assert.equal(c.calls.spawns.length,0);
});

test('Catalog ignores UNC, device paths, traversal, streams, mapped drives and aliases before launch',async()=>{
  const c=fixture();
  for (const bad of ['\\\\share\\server\\file.exe','\\\\?\\C:\\dir\\file.exe','C:\\a\\..\\file.exe',
    'C:\\one.exe:two.exe','C:\\bin\\NUL.exe','C:\\foo.exe /arg','file.exe','C:/foo.exe',
    'Z:\\mapped.exe','file://other/file.exe','C:\\start.cmd','C:\\shortcut.lnk','C:\\\u202efile.exe']) {
    c.calls.selection=[bad];
    await assert.rejects(c.choose());
    await assert.rejects(c.launch({id:custom,path:bad}));
  }
  assert.equal(c.calls.lookups.length,0);
  c.calls.selection=[sample];
  c.calls.realpath='\\\\somewhere\\other\\file.exe';
  await assert.rejects(c.choose());
  await assert.rejects(c.launch({id:custom,path:sample}));
  c.calls.realpath=null;
  await assert.rejects(c.launch({id:'chrome',path:sample}));
  await assert.rejects(c.launch({id:'unknown',path:sample}));
  c.calls.files.delete(sample);
  await assert.rejects(c.launch({id:custom,path:sample}),/недоступна/);
  assert.equal(c.calls.spawns.length,0);
});

test('Catalog launch passes only the chosen local file, without a shell, arguments or proxy overrides',async()=>{
  const c=fixture();
  const e=await c.choose();
  assert.equal(await c.launch({...e,args:['--proxy-server=bad'],command:'no',env:{ALL_PROXY:'bad'}}),true);
  const call=c.calls.spawns[0];
  assert.equal(call.file,sample);
  assert.deepEqual(call.args,[]);
  assert.equal(call.options.shell,false);
  assert.equal(call.options.detached,true);
  assert.equal(call.options.cwd,'C:\\Programs\\Фото и дизайн');
  assert(!Object.keys(call.options.env).some(k=>/PROXY|NODE|ELECTRON|CODEX|COMPANION/i.test(k)));
  assert(c.calls.unref);
  await c.launch({id:'chrome',path:browser});
  assert.equal(c.calls.spawns[1].file,browser);
  c.calls.errors.spawn=true;
  await assert.rejects(c.launch(e),/не смогла открыть/);
  c.calls.errors.throw=true;
  await assert.rejects(c.launch(e),/не смогла открыть/);
});

test('Catalog packaged Codex launches via its fixed app alias only after fresh identification',async()=>{
  const c=fixture();
  const [entry]=await c.discover();
  await c.launch(entry);
  assert.equal(c.calls.spawns[0].file,'C:\\Local\\Microsoft\\WindowsApps\\OpenAI.Codex_2p2nqsd0c76g0\\chatgpt-desktop.exe');
  c.calls.packages={};
  await assert.rejects(c.launch(entry),/недоступна/);
  assert.equal(c.calls.spawns.length,1);
});

test('Catalog status compares paths in the current session without reading arguments or exposing raw failures',async()=>{
  const c=fixture();
  assert.deepEqual(await c.running([{id:'empty'}]),[]);
  assert.equal(c.calls.scripts.length,0);
  c.calls.ids=[0,0];
  const entries=[{id:'one',path:sample},{id:'two',path:browser}];
  assert.deepEqual(await c.running(entries),['one']);
  const probe=c.calls.scripts[0];
  assert.equal(probe.options.windowsHide,true);
  assert(!probe.text.includes(sample));
  assert(!probe.text.includes('CommandLine'));
  assert.match(probe.text,/SessionId=/);
  assert.deepEqual(JSON.parse(probe.options.env.COMPANION_DEMO_FILES).files,[sample,browser]);
  c.calls.ids=[22];
  await assert.rejects(c.running(entries),/проверить/);
  c.calls.errors.execute=true;
  await assert.rejects(c.running(entries),{message:'Не удалось проверить, какие программы открыты.'});
});
