'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const identity = /^[1-9]\d{0,9}:[1-9]\d{0,18}$/;
const statusError = 'Не удалось проверить приложение Copilot.';
const errors = {
  missing:'Приложение Copilot не найдено. Открой сайт через меню значка.',
  other:'Copilot уже открыт с другим подключением. Подтверди перезапуск.',
  changed:'Окно Copilot изменилось. Повтори запуск.',
  failed:'Не удалось открыть Copilot через VPS для AI. Попробуй ещё раз.'
};

// Process arguments and window handles never leave this helper. A routed
// Chromium child or a separate user profile is not our application window.
const script = String.raw`
$ErrorActionPreference='Stop'
$mode=$env:COMPANION_COPILOT_MODE
$proxy=$env:COMPANION_COPILOT_PROXY
$approval=$env:COMPANION_COPILOT_APPROVAL
$env:COMPANION_COPILOT_MODE=$env:COMPANION_COPILOT_PROXY=$env:COMPANION_COPILOT_APPROVAL=$null
$session=[Diagnostics.Process]::GetCurrentProcess().SessionId
$file=Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft\Copilot\Application\copilotapp.exe'
function Result($state,$id='') {
  ConvertTo-Json -Compress -InputObject @{state=$state;identity=$id}
}
function Root {
  $filter="SessionId=$session AND Name='copilotapp.exe'"
  $rows=Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,ExecutablePath,CreationDate,CommandLine
  $match=$null
  foreach($row in $rows){
    if($row.ExecutablePath -ne $file){continue}
    if(!$row.CommandLine){throw 'unreadable'}
    $skip=$blocked=$routed=$false
    foreach($token in [regex]::Matches([string]$row.CommandLine,'(?:"[^"]*"|[^\s"])+')){
      $arg=$token.Value.Replace('"','')
      if($arg -eq '--'){break}
      if($arg -match '^--(type|user-data-dir|profile-directory|guest|inprivate|incognito)(=|$)'){$skip=$true;break}
      if($arg -match '^--(no-proxy-server|proxy-auto-detect|proxy-pac-url|proxy-bypass-list)(=|$)'){$blocked=$true}
      if($arg -match '^--proxy-server=(.*)$'){$routed=$Matches[1] -in $proxy,($proxy+'/')}
    }
    if($skip){continue}
    $proc=Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
    if(!$proc){continue}
    $null=$proc.Handle
    if($proc.HasExited){continue}
    if($match -or $proc.Path -ne $file -or $proc.SessionId -ne $session -or
      [Math]::Abs(($proc.StartTime-$row.CreationDate).Ticks) -gt 10){throw 'ambiguous'}
    $match=@{process=$proc;key=('{0}:{1}' -f $proc.Id,$proc.StartTime.ToUniversalTime().Ticks);routed=($routed -and !$blocked)}
  }
  return $match
}
if(!(Test-Path -LiteralPath $file -PathType Leaf)){Result 'missing';return}
$root=Root
if($mode -eq 'inspect'){
  if(!$root){Result 'closed'}
  elseif($root.routed){Result 'routed' $root.key}
  else{Result 'other' $root.key}
  return
}
if($mode -ne 'open'){throw 'unexpected operation'}
if($approval -and (!$root -or $root.key -cne $approval -or $root.routed)){Result 'changed';return}
if($root -and !$root.routed -and !$approval){Result 'other';return}
$sig=Get-AuthenticodeSignature -LiteralPath $file
if($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(^|, )O=Microsoft Corporation(,|$)'){throw 'signature'}
if($root){
  $proc=$root.process
  if($proc.HasExited){Result 'changed';return}
  if($root.routed){
    if($proc.MainWindowHandle -ne [IntPtr]::Zero){
      $shell=New-Object -ComObject WScript.Shell
      if($shell.AppActivate([int]$proc.Id)){Result 'ok';return}
    }
  } else {
    # This branch requires approval bound to this exact process. The X
    # button often leaves the original Copilot root resident in the tray.
    if(!$approval -or $root.key -cne $approval){Result 'changed';return}
    if($proc.MainWindowHandle -ne [IntPtr]::Zero){
      if(!$proc.CloseMainWindow()){Result 'changed';return}
      $null=$proc.WaitForExit(1800)
    }
    if(!$proc.HasExited){
      $proc.Refresh()
      if($proc.MainWindowHandle -ne [IntPtr]::Zero){Result 'changed';return}
      $proc.Kill()
      if(!$proc.WaitForExit(4000)){Result 'changed';return}
    }
    if(Root){Result 'changed';return}
  }
}
# Directly start the installed client; the ms-copilot protocol handler by
# itself drops the proxy switch. No shell expansion or profile replacement.
$null=Start-Process -FilePath $file -WorkingDirectory (Split-Path -Parent $file) -ArgumentList @(('--proxy-server='+$proxy),'ms-copilot:') -WindowStyle Normal
for($i=0;$i -lt 12;$i++){
  Start-Sleep -Milliseconds 350
  $active=Root
  if($active -and $active.routed){Result 'ok';return}
}
Result 'failed'
`;
const encoded=Buffer.from(script,'utf16le').toString('base64');

function createCopilot({ execute=promisify(execFile) }={}) {
  let opening=false;
  async function request(mode, proxy, approval='') {
    if(typeof proxy!=='string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(proxy) ||
       Number(proxy.split(':').at(-1).replace('/',''))>65535 ||
       typeof approval!=='string' || (approval && !identity.test(approval))) throw Error(statusError);
    const env={...process.env,COMPANION_COPILOT_MODE:mode,COMPANION_COPILOT_PROXY:proxy.replace(/\/$/,''),
      COMPANION_COPILOT_APPROVAL:approval};
    delete env.PSModulePath;
    const {stdout}=await execute(powershell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encoded],{
      env,windowsHide:true,timeout:mode==='inspect'?6000:20000,maxBuffer:16384
    });
    return JSON.parse(stdout);
  }
  async function inspect({proxy}={}) {
    try {
      const result=await request('inspect',proxy);
      const {state,identity:key}=result;
      if(typeof key==='string' && (['missing','closed'].includes(state)?key==='':
        ['other','routed'].includes(state)&&identity.test(key))) return {state,identity:key};
    } catch { /* Never expose subprocess errors or command lines. */ }
    throw Error(statusError);
  }
  async function open({proxy,approvedIdentity}={}) {
    if(opening) return {ok:false,error:'Copilot уже запускается.'};
    opening=true;
    try {
      const {state}=await request('open',proxy,approvedIdentity);
      if(state==='ok') return {ok:true};
      if(Object.hasOwn(errors,state)) return {ok:false,error:errors[state]};
    } catch { /* Only return fixed user-facing errors. */ }
    finally { opening=false; }
    return {ok:false,error:errors.failed};
  }
  return {inspect,open};
}

module.exports={createCopilot};
