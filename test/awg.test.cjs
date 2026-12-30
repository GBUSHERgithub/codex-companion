const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {SettingsStore}=require('../src/settings.cjs');
test('AWG uses a fixed managed HTTP endpoint and preserves the external proxy',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cc-awg-settings-'));
 try {
  const s=new SettingsStore(dir,{}); s.save({connectionMode:'local',localProxy:{protocol:'socks5',port:10808}});
  s.save({connectionMode:'awg'});
  assert.deepEqual(s.public().localProxy,{protocol:'http',port:19081});
  assert.deepEqual(s.public().externalLocalProxy,{protocol:'socks5',port:10808});
  const loaded=new SettingsStore(dir,{}); assert.equal(loaded.public().connectionMode,'awg');
  loaded.save({connectionMode:'local'}); assert.deepEqual(loaded.public().localProxy,{protocol:'socks5',port:10808});
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
test('AWG engine fails safely when no config is installed',async()=>{
 const {AwgEngine}=require('../src/awg-engine.cjs');
 const e=new AwgEngine({root:path.join(os.tmpdir(),'nonexistent-awg-config')});
 await assert.rejects(e.start(),/Amnezia/); assert.equal(e.running,false);
});
