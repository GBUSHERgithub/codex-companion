'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {createBackend} = require('../src/codex.cjs');
const path = require('node:path').win32;
const local = 'C:\\Users\\test\\AppData\\Local';
const packageName = 'OpenAI.Codex_26.1218.6710.0_x64__2p2nqsd0c76g0';
const desktopPath = path.join('C:\\Program Files\\WindowsApps',packageName,'app','ChatGPT.exe');
const aliasPath = path.join(local,'Microsoft','WindowsApps','OpenAI.Codex_2p2nqsd0c76g0','chatgpt-desktop.exe');
const entry = {aliasPath,desktop:desktopPath,packageName};
function fixture({alias=entry, check='ok', spawnError=false}={}) {
  const events=[], backend=createBackend({
    platform:'win32',env:{LOCALAPPDATA:local,HTTP_PROXY:'invalid',ELECTRON_RUN_AS_NODE:'1'},
    fs:{stat:async name=>({isFile:()=>name===desktopPath})},
    spawn(file,args,opts){
      const child = Object.assign(new EventEmitter(), {stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),
        exitCode:null,signalCode:null,unref(){},pid:2121});
      let input = '';
      child.stdin.on('data',part=>input+=part);
      if (/powershell.exe$/i.test(file)) {
        const script = Buffer.from(args.at(-1),'base64').toString('utf16le');
        const kind = script.includes('Get-AppxPackageManifest')?'alias':script.includes('GetPackageFullName')?'verify':'snapshot';
        events.push({kind,script});
        setImmediate(()=>{
          if(kind==='verify') events.at(-1).expected=JSON.parse(Buffer.from(input,'base64'));
          child.stdout.write(kind==='alias'? JSON.stringify(alias):kind==='verify'?check:'[]');
          child.exitCode=0; child.emit('close',0);
        });
      } else {
        events.push({kind:'desktop',file,args,opts});
        setImmediate(()=>spawnError?child.emit('error',Object.assign(new Error('failed'),{code:'ENOENT'})):child.emit('spawn'));
      }
      return child;
    }
  });
  return {events,run:proxyUrl=>backend.launchCodex({desktopPath,proxyUrl})};
}
for (const port of [18899,18900]) test('Packaged ChatGPT through proxy '+port,async()=>{
  const {run,events}=fixture(),proxy='http://127.0.0.1:'+port;
  assert.deepEqual(await run(proxy),{pid:2121,restarted:false});
  assert.deepEqual(events.map(e=>e.kind),['alias','snapshot','desktop','verify']);
  assert.ok(events[0].script.includes('OpenAI.Codex_2p2nqsd0c76g0\\chatgpt-desktop.exe'));
  const {file,args,opts}=events[2];
  assert.equal(file,aliasPath);assert.equal(opts.cwd,path.dirname(desktopPath));
  assert.equal(opts.shell,false);assert.equal(opts.windowsHide,false);
  assert.deepEqual(args,['--proxy-server='+proxy]);
  assert.equal(opts.env.ELECTRON_RUN_AS_NODE,undefined);
  for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY'])assert.equal(opts.env[key],proxy);
  assert.deepEqual(events[3].expected,{pid:2121,packageName,desktop:desktopPath,proxy});
});
test('Missing alias, different package and wrong path fail before stopping any process',async()=>{
  for (const alias of [null,{...entry,packageName:'other'}, {...entry,desktop:'C:\\other.exe'}, {...entry,aliasPath:'C:\\other.exe'}]){
    const {run,events}=fixture({alias});
    await assert.rejects(run(),{code:'DESKTOP_ALIAS_MISSING'});
    assert.deepEqual(events.map(e=>e.kind),['alias']);
  }
});
test('A missing identity, changed proxy or vanished process never reports success',async()=>{
  for (const check of ['identity','proxy','']) {
    const {run}=fixture({check}); await assert.rejects(run(),{code:'DESKTOP_IDENTITY_FAILED'});
  }
});
test('Failed alias activation does not fall back to direct ChatGPT.exe',async()=>{
  const {run,events}=fixture({spawnError:true});
  await assert.rejects(run(),{code:'DESKTOP_START_FAILED'});
  assert.deepEqual(events.map(e=>e.kind),['alias','snapshot','desktop']);
  assert.equal(events.at(-1).file,aliasPath);
});
