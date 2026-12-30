param([Parameter(Mandatory=$true)] [string]$Build)
$ErrorActionPreference='Stop'
$path=(Resolve-Path -LiteralPath $Build).Path
if([IO.Path]::GetDirectoryName($path) -ne $PSScriptRoot -or [IO.Path]::GetFileName($path) -notmatch '^qa-[a-z0-9]+$' -or (Get-Item -LiteralPath $path).LinkType){throw 'Unexpected QA directory'}
$exe=Join-Path $path 'Companion-Demo-1.0.0-Setup.exe'
$zip=Join-Path $path 'Companion-Demo-1.0.0-Portable.zip'
$target=Join-Path $path 'Папка для теста\Программы\Companion Demo'
$portable=Join-Path $path 'Мои проекты\Портативный вариант'
if(!(Test-Path -LiteralPath "$path/fixture.sha256") -or (Get-FileHash -LiteralPath $exe).Hash -ne (Get-Content -LiteralPath "$path/fixture.sha256") -or (Test-Path -LiteralPath $target) -or (Test-Path -LiteralPath $portable)){throw 'Use a fresh, authorized fixture'}
function Invoke-CheckedDemoFile([string]$File,[string[]]$Arguments,[int]$Expected=0){
  $real=(Resolve-Path -LiteralPath $File).Path
  if(!$real.StartsWith($path+'\', [StringComparison]::OrdinalIgnoreCase)){throw 'Invalid QA location'}
  $p=Start-Process -FilePath $real -ArgumentList $Arguments -WorkingDirectory (Split-Path -Parent $real) -PassThru -WindowStyle Hidden
  if(!$p.WaitForExit(45000)){throw "Timeout $File"}
  if($p.ExitCode -ne $Expected){throw "$File exited $($p.ExitCode), expected $Expected"}
}
function Confirm-DemoPayload([string]$Where){
  $ref=Join-Path $path 'Companion Demo'
  $count=0
  Get-ChildItem -LiteralPath $ref -File -Recurse|ForEach-Object{
    $rel=$_.FullName.Substring($ref.Length+1)
    $other=Join-Path $Where $rel
    if((Get-FileHash -LiteralPath $_.FullName).Hash -ne (Get-FileHash -LiteralPath $other).Hash){throw "Mismatch $rel"}
    $count++
  }
  if($count -lt 60){throw 'Missing runtime files'}
  Write-Output "Verified $count runtime files"
}
function Confirm-DemoStart([string]$Where){
  Invoke-CheckedDemoFile "$Where\Companion Demo.exe" @('--disable-background-networking','--disable-gpu','--disable-crash-reporter')
  $result=Get-Content -LiteralPath "$Where/test-result.json" -Raw|ConvertFrom-Json
  if($result.name -ne 'Companion Demo' -or $result.version -ne '1.0.0' -or $result.electron -ne '45.0.0' -or !$result.application){throw 'Invalid runtime'}
  Write-Output "OK $($result.name) $($result.version), Electron $($result.electron)"
}
Invoke-CheckedDemoFile $exe @('/S')
Confirm-DemoPayload $target
Write-Output 'Initial install OK'
Invoke-CheckedDemoFile $exe @('/S')
Confirm-DemoPayload $target
Write-Output 'In-place update OK'
$hold=[IO.File]::Open("$target\Companion Demo.exe",[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
try { Invoke-CheckedDemoFile $exe @('/S') 2 } finally {$hold.Dispose()}
Confirm-DemoPayload $target
Write-Output 'Update refused while locked'
Confirm-DemoStart $target
Invoke-CheckedDemoFile "$target\Uninstall.exe" @('/S')
$clock=[Diagnostics.Stopwatch]::StartNew()
while((Test-Path -LiteralPath "$target\CompanionDemo.install") -and $clock.Elapsed.TotalSeconds -lt 12){Start-Sleep -Milliseconds 300}
if((Test-Path -LiteralPath "$target\Companion Demo.exe") -or (Test-Path -LiteralPath "$target\resources\app.asar") -or (Test-Path -LiteralPath "$target\CompanionDemo.install") -or !(Test-Path -LiteralPath "$target\test-result.json")){throw 'Unexpected removal behavior'}
Write-Output 'Removed only tracked files'
Invoke-CheckedDemoFile $exe @('/S') 2
if(!(Test-Path -LiteralPath "$target\test-result.json")){throw 'Foreign files lost'}
Write-Output 'Unowned install destination refused'
if(Test-Path -LiteralPath $zip){
  New-Item -ItemType Directory -Path $portable|Out-Null
  tar.exe -xf $zip -C $portable
  if($LASTEXITCODE){throw 'Portable extract failed'}
  Confirm-DemoPayload "$portable\Companion Demo"
  Confirm-DemoStart "$portable\Companion Demo"
  Write-Output 'Portable path with spaces and Cyrillic OK'
}
