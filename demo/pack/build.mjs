import { createPackage, listPackage, extractFile } from '@electron/asar';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import rcedit from 'rcedit';

const here = path.dirname(fileURLToPath(import.meta.url));
process.chdir(here);
const fixture = process.argv.includes('--fixture');
const dry = process.argv.includes('--dry');
const fixtureOnly = process.argv.includes('--qa');
const folder = path.join(here, '..');
const version = '1.0.0';
const stem = 'Companion-Demo-' + version;
const name = 'Companion Demo';
const binary = name + '.exe';
const sha = f => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const copy=(src,dest)=>{ fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(src,dest,fs.constants.COPYFILE_EXCL) };
const write=(target,source)=>fs.writeFileSync(target,source,{encoding:'utf8',flag:'wx'});
const execute=(cmd,args,opts={})=>execFileSync(cmd,args,{encoding:'utf8',windowsHide:true,stdio:'inherit',...opts});
const read=(cmd,args)=>execute(cmd,args,{stdio:['ignore','pipe','inherit']}).trim();
const zip = path.join(here, 'node_modules','7zip-bin','win','x64','7za.exe');
const nsisPath=path.join(here,'nsis','nsis-bundle','windows');
const makensis=path.join(nsisPath,'makensis.exe');
const dist=path.join(here,'downloads','electron-v45.0.0-win32-x64.zip');
const bundle=path.join(here,'downloads','nsis-bundle-3.12.tar.gz');
const pwsh='pwsh.exe';
assert.equal(process.platform,'win32');
assert.equal(sha(dist),'ae53887a23bb640369c93dbd38c408a2af5c0deb86f2fa76c6c244cb444b7f47');
assert.equal(sha(bundle),'56997fdefe25e7928a1a68b4583d08b240b66cf660234053b20131a74cc082f4');
assert.equal(sha(makensis),'b043e554afefbfc56315669d0b4779793aeae67f0f2a7a790e2ea91f05298eff');
assert.equal(sha(path.join(nsisPath,'Bin','makensis.exe')),'7144fb5e10113752a92c743b55d0d7bea9c842d4d9cdbfe3d63b092f3c9debf3');
assert.equal(sha(zip),'b0cfdeaf429f5cc53f85123dd8f5a5feb92c19d31aa34df257edf9a26be05f95');
assert.equal(sha(path.join(here,'node_modules','rcedit','bin','rcedit-x64.exe')),'b8dda19cd775798beeca7b4bf6fe2d27580d38d7d8c833ea173f7a1ba529d9cb');
assert.equal(read(makensis,['/VERSION']),'v3.12');
assert.deepEqual(JSON.parse(fs.readFileSync('node_modules/electron/checksums.json','utf8'))[path.basename(dist)],sha(dist));
function files(dir,root=dir){
  assert(!fs.lstatSync(dir).isSymbolicLink());
  const result=[];
  for(const name of fs.readdirSync(dir)){
    if(/[\0$"%!;:\r\n]/.test(name))throw Error('Unsafe filename');
    const p=path.join(dir,name),stat=fs.lstatSync(p);
    if(stat.isDirectory()) result.push(...files(p,root));
    else {assert(stat.isFile()&&!stat.isSymbolicLink());result.push(path.relative(root,p))}
  }
  return result.sort();
}
const build=fs.mkdtempSync(path.join(here,fixture?'qa-':'dist-'));
console.log('Building',build);
const out=fixture||dry ? build : path.join(here,'..','..','outputs');
assert(fs.lstatSync(out).isDirectory()&&!fs.lstatSync(out).isSymbolicLink());
const source=path.join(build,'input');
const release=path.join(build,name);
const appExe=path.join(release,binary);
const asar=path.join(release,'resources','app.asar');
const icon=path.join(build,'icon.ico');
const fixtureMain="const {app}=require('electron'),fs=require('node:fs'),path=require('node:path');const dir=path.dirname(process.execPath);app.setPath('userData',dir);app.setPath('sessionData',dir);fs.writeFileSync(path.join(dir,'test-result.json'),JSON.stringify({name:app.getName(),version:app.getVersion(),electron:process.versions.electron,application:app.isPackaged}));app.exit(0);";
const fixtureMeta={name:'companion-desktop-demo',productName:name,version,main:'src/main.cjs'};
if(fixture){
  fs.mkdirSync(path.join(source,'src'),{recursive:true});
  write(path.join(source,'src','main.cjs'),fixtureMain);
  write(path.join(source,'package.json'),JSON.stringify(fixtureMeta));
  write(path.join(source,'THIRD_PARTY_NOTICES.md'),'Electron test build');
  copy(path.join(folder,'assets','icon.ico'),path.join(source,'assets','icon.ico'));
} else {
  const meta=JSON.parse(fs.readFileSync(path.join(folder,'package.json'),'utf8'));
  for(const [key,value] of Object.entries(fixtureMeta)) assert.equal(meta[key],value,key);
  assert.equal(Object.keys(meta.dependencies||{}).length,0);
  const selected=['package.json','THIRD_PARTY_NOTICES.md'];
  for(const dir of ['src','assets']){
    for(const rel of files(path.join(folder,dir))){
      assert(/^[a-z0-9_-][a-z0-9_. -]*\.(?:js|cjs|css|html|svg|png|ico|woff2?|json|webp|mjs)$/i.test(path.basename(rel)),'Unexpected source '+rel);
      selected.push(path.join(dir,rel));
    }
  }
  for(const rel of selected){
    const src=path.join(folder,rel);
    assert(fs.lstatSync(src).isFile());
    const bytes=fs.readFileSync(src);
    for(const marker of ['-----BEGIN PRIVATE KEY-----','-----BEGIN OPENSSH PRIVATE KEY-----','-----BEGIN RSA PRIVATE KEY-----','local.'+process.env.USERNAME?.toLowerCase(),process.env.USERPROFILE,process.env.USERPROFILE?.replaceAll('\\','\\\\'),process.env.USERPROFILE?.replaceAll('\\','/'),process.env.COMPUTERNAME].filter(v=>v?.length>=7)){
      assert(!bytes.includes(marker)&&!bytes.includes(Buffer.from(marker,'utf16le')),'Private build marker in '+rel);
    }
    copy(src,path.join(source,rel));
  }
  assert(fs.existsSync(path.join(source,'src','main.cjs')));
}
copy(path.join(source,'assets','icon.ico'),icon);
execute(pwsh,['-NoLogo','-NoProfile','-NonInteractive','-File',path.join(here,'brand.ps1'),'-IconFile',icon,'-BitmapFile',path.join(build,'brand.bmp')]);
fs.mkdirSync(release);
execute('tar.exe',['-xf',dist,'-C',release,'--exclude','resources/default_app.asar']);
assert.equal(fs.readFileSync(path.join(release,'version'),'utf8').trim(),'45.0.0');
assert(!fs.existsSync(path.join(release,'resources','default_app.asar')));
fs.renameSync(path.join(release,'electron.exe'),appExe);
fs.renameSync(path.join(release,'LICENSE'),path.join(release,'LICENSE.electron.txt'));
fs.mkdirSync(path.dirname(asar),{recursive:true});
await createPackage(source,asar);
const packed=listPackage(asar).map(x=>x.replace(/^[/\\]/,''));
const inputFiles=files(source);
for (const file of inputFiles) {
  assert(packed.includes(file));
  assert(fs.readFileSync(path.join(source,file)).equals(extractFile(asar,file)));
}
assert(!packed.some(s=>/node_modules|(^|[\\/])test([\\/]|$)|\.env|settings\.json|codex-server|\.log$|\.bak$/i.test(s)));
console.log('ASAR verified:',inputFiles.length,'files',sha(asar));
await rcedit(appExe,{
  icon,
  'version-string':{ProductName:name,FileDescription:name,InternalName:name,OriginalFilename:binary,CompanyName:'Companion',LegalCopyright:'Companion Demo'},
  'file-version':version+'.0','product-version':version+'.0'
});
const psFile=appExe.replaceAll("'","''");
const info=JSON.parse(read(pwsh,['-NoProfile','-NonInteractive','-Command',"(Get-Item -LiteralPath '"+psFile+"').VersionInfo | Select-Object FileDescription,OriginalFilename,ProductName,ProductVersion,CompanyName |ConvertTo-Json -Compress"]));
assert.equal(info.FileDescription,name);
assert.equal(info.ProductName,name);
assert.equal(info.OriginalFilename,binary);
assert.match(info.ProductVersion,/^1\.0\.0(\.0)?$/);
console.log('PE verified',info);
const releaseFiles=files(release);
const dirs=[...new Set(releaseFiles.map(f=>path.dirname(f)))].sort();
assert.deepEqual(dirs,['.','locales','resources']);
const lines=['!macro CopyPayload'];
for(const d of dirs){
  lines.push('SetOutPath "$WorkDir'+(d==='.'?'':'\\'+d)+'"');
  for(const file of releaseFiles.filter(f=>path.dirname(f)===d))lines.push('File "'+path.join(release,file)+'"');
}
lines.push('!macroend','!macro RemovePayload Base');
for(const file of [...releaseFiles,'Uninstall.exe','CompanionDemo.install']){
  lines.push('Delete "${Base}\\'+file+'"');
}
for(const d of dirs.reverse()){
  lines.push('RMDir "${Base}'+(d==='.'?'':'\\'+d)+'"');
}
lines.push('!macroend');
write(path.join(build,'files.nsh'),'\ufeff'+lines.join('\r\n')+'\r\n');
const size=Math.ceil(releaseFiles.reduce((acc,f)=>acc+fs.statSync(path.join(release,f)).size,0)/1024)+196;
const portable=path.join(build,stem+'-Portable.zip');
const setup=path.join(build,'Bundle.exe');
const finished=path.join(build,stem+'-Setup.exe');
if(!fixtureOnly){
  execute(zip,['a','-tzip','-mx=3','-mmt=4','-bso0','-bsp0',portable,name],{cwd:build});
  execute(zip,['t','-bso0','-bsp0',portable]);
  console.log('Portable ZIP verified');
}
if (!dry||fixture) {
  execute(makensis,['/INPUTCHARSET','UTF8','/V2','/DBUILD='+build,'/DSIZE_KB='+size,...(fixture?['/DFIXTURE']:[]),path.join(here,'installer.nsi')],{env:{...process.env,NSISDIR:nsisPath}});
  assert(fs.statSync(setup).size>70_000_000);
  fs.renameSync(setup,finished);
  if(fixture)write(path.join(build,'fixture.sha256'),sha(finished));
}
if(!fixture&&!dry) {
  for(const file of [finished,portable]){
    const dest=path.join(out,path.basename(file));
    if(fs.existsSync(dest)){
      assert(fs.lstatSync(dest).isFile());
      fs.copyFileSync(dest,path.join(build,'prior-'+path.basename(file)),fs.constants.COPYFILE_EXCL);
    }
    fs.copyFileSync(file,dest);
    assert.equal(sha(dest),sha(file));
    console.log(path.basename(file),fs.statSync(dest).size,sha(dest));
  }
}
console.log('Ready',build);
