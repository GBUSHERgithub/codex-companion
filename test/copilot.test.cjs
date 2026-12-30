'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {createCopilot}=require('../src/copilot.cjs');
const proxy='http://127.0.0.1:18900';

test('Copilot accepts only a loopback web proxy and a process-bound approval',async()=>{
  const seen=[];
  const cp=createCopilot({execute:async(exe,args,options)=>{
    assert.match(exe,/WindowsPowerShell\\v1.0\\powershell\.exe$/i);
    assert(options.windowsHide);
    assert(!args.join(' ').includes(proxy));
    seen.push(options.env.COMPANION_COPILOT_PROXY);
    return {stdout:'{"state":"routed","identity":"123:456","arguments":"private"}'};
  }});
  for(const value of ['http://other.test:80','http://127.0.0.1:0','http://127.0.0.1:65536',proxy+';x',proxy+'/x',null]){
    await assert.rejects(cp.inspect({proxy:value}));
    assert.equal((await cp.open({proxy:value})).ok,false);
  }
  assert.equal((await cp.open({proxy,approvedIdentity:'123'})).ok,false);
  assert.deepEqual(seen,[]);
  assert.deepEqual(await cp.inspect({proxy:proxy+'/'}),{state:'routed',identity:'123:456'});
  assert.deepEqual(seen,[proxy]);
});

test('Copilot subprocess failures and malformed identities never reach the UI',async()=>{
  for(const execute of [async()=>{throw Error('private');},async()=>({stdout:'private'}),
    async()=>({stdout:'{"state":"other","identity":"invalid"}'})]){
    const cp=createCopilot({execute});
    await assert.rejects(cp.inspect({proxy}),{message:'Не удалось проверить приложение Copilot.'});
    const result=await cp.open({proxy});
    assert(!result.ok);
    assert(!result.error.includes('private'));
  }
});

test('Concurrent clicks cannot create a second Copilot launch',async()=>{
  let complete;
  const cp=createCopilot({execute:()=>new Promise(resolve=>{complete=resolve;})});
  const first=cp.open({proxy});
  assert.equal((await cp.open({proxy})).ok,false);
  complete({stdout:'{"state":"ok"}'});
  assert.equal((await first).ok,true);
});

const windows={skip:process.platform!=='win32',timeout:30000};
// Substitute every external process operation. Exercise parsing, approval,
// close/focus/launch decisions and argument forwarding against synthetic rows.
const fake=String.raw`
$time=[DateTime]::new(2021,1,1,0,0,0,[DateTimeKind]::Utc)
function Test-FakePath {param($LiteralPath,$PathType); return $true}
function Get-FakeSignature {
  return @{Status='Valid';SignerCertificate=@{Subject='CN=Microsoft Corporation, O=Microsoft Corporation, C=US'}}
}
function Get-FakeRows {
  param($ClassName,$Filter,$Property)
  if ($Filter -notmatch "SessionId=\d+ AND Name='copilotapp.exe'"){throw 'scope'}
  foreach($extra in '--user-data-dir=x','--profile-directory=Extra','--type=renderer'){
    [pscustomobject]@{ProcessId=9;ExecutablePath=$file;CommandLine='fake.exe '+$extra;CreationDate=$time}
  }
  if($env:FAKE_MODE -ne 'closed'){
    $line='fake.exe'
    if($env:FAKE_MODE -eq 'routed'){$line+=' --proxy-server="'+$proxy+'"'}
    if($env:FAKE_MODE -eq 'other'){$line+=' --proxy-server='+$proxy+' --no-proxy-server'}
    [pscustomobject]@{ProcessId=123;ExecutablePath=$file;CommandLine=$line;CreationDate=$time}
  }
}
function Get-FakeProcess {
  param($Id,$ErrorAction)
  if($Id -ne 123){throw 'wrong target'}
  $proc=[pscustomobject]@{Id=123;StartTime=$time;SessionId=$session;Path=$file;HasExited=$false;MainWindowHandle=[intptr]1}
  Add-Member -InputObject $proc -MemberType ScriptMethod -Name FakeClose -Value {
    if(!$env:FAKE_CLOSE){throw 'unapproved close'}
    if($env:FAKE_CLOSE -eq 'allow'){$this.MainWindowHandle=[intptr]::Zero}
    return $true
  }
  Add-Member -InputObject $proc -MemberType ScriptMethod -Name WaitForExit -Value {return $this.HasExited}
  Add-Member -InputObject $proc -MemberType ScriptMethod -Name Refresh -Value {}
  Add-Member -InputObject $proc -MemberType ScriptMethod -Name FakeKill -Value {
    if($this.MainWindowHandle -ne [intptr]::Zero -or $env:FAKE_CLOSE -ne 'allow'){throw 'unsafe stop'}
    $this.HasExited=$true
    $env:FAKE_MODE='closed'
  }
  return $proc
}
function Get-FakeFocus {
  param($ComObject)
  $value=[pscustomobject]@{}
  Add-Member -InputObject $value -MemberType ScriptMethod -Name AppActivate -Value {return $args[0] -eq 123}
  return $value
}
function Invoke-FakeStart {
  param($FilePath,$WorkingDirectory,$ArgumentList,$WindowStyle)
  if($env:FAKE_MODE -ne 'closed' -or $FilePath -ne $file -or $WindowStyle -ne 'Normal' -or
    $ArgumentList.Count -ne 2 -or $ArgumentList[0] -ne ('--proxy-server='+$proxy) -or $ArgumentList[1] -ne 'ms-copilot:'){throw 'launch'}
  $env:FAKE_MODE='routed'
}
`;
function simulated(mode,close=''){
  return createCopilot({execute:(exe,args,options)=>{
    const source=Buffer.from(args.at(-1),'base64').toString('utf16le')
      .replaceAll('Get-CimInstance','Get-FakeRows').replaceAll('Get-Process','Get-FakeProcess')
      .replaceAll('Get-AuthenticodeSignature','Get-FakeSignature').replaceAll('Test-Path','Test-FakePath')
      .replaceAll('New-Object','Get-FakeFocus').replaceAll('Start-Process','Invoke-FakeStart')
      .replaceAll('.CloseMainWindow()', '.FakeClose()').replaceAll('.Kill()', '.FakeKill()');
    assert.doesNotMatch(source,/Get-CimInstance|Get-Process|Start-Process|Stop-Process|\.Kill\(|\.CloseMainWindow\(|New-Object/i);
    const code=Buffer.from(fake+source,'utf16le').toString('base64');
    return promisify(execFile)(exe,[...args.slice(0,-1),code],{...options,env:{...options.env,FAKE_MODE:mode,FAKE_CLOSE:close}});
  }});
}

test('Copilot ignores separate profiles, starts with exactly the two approved arguments and focuses a routed root',windows,async()=>{
  const closed=simulated('closed');
  assert.deepEqual(await closed.inspect({proxy}),{state:'closed',identity:''});
  assert.deepEqual(await closed.open({proxy}),{ok:true});
  const routed=simulated('routed');
  assert.equal((await routed.inspect({proxy})).state,'routed');
  assert.deepEqual(await routed.open({proxy}),{ok:true});
});

test('Copilot restarts only the approved root if it has really gone into the tray',windows,async()=>{
  const cp=simulated('other');
  const {state,identity}=await cp.inspect({proxy});
  assert.equal(state,'other');
  assert.match(identity,/^123:\d+$/);
  assert.match((await cp.open({proxy})).error,/Подтверди/);
  assert.match((await cp.open({proxy,approvedIdentity:'123:1'})).error,/изменилось/);
  assert.match((await simulated('other','refuse').open({proxy,approvedIdentity:identity})).error,/изменилось/);
  assert.deepEqual(await simulated('other','allow').open({proxy,approvedIdentity:identity}),{ok:true});
});
