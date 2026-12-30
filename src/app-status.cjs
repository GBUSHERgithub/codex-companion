'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { proxyEnvironment } = require('./codex.cjs');

const run = promisify(execFile);
const keys = ['codex', 'vscode', 'discord', 'focused', 'codexOpen', 'copilot', 'copilotOpen'];
const powershell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// Keep command lines inside PowerShell. An unproxied Code profile may be open
// alongside Companion's own profile, so focus only a matching root by PID.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$filter = "SessionId=$session AND (Name='ChatGPT.exe' OR Name='Code.exe' OR Name='Discord.exe' OR Name='copilotapp.exe')"
$apps = @{ 'ChatGPT.exe'='codex'; 'Code.exe'='vscode'; 'Discord.exe'='discord'; 'copilotapp.exe'='copilot' }
$result = @{ codex=$false; vscode=$false; discord=$false; focused=$false; codexOpen=$false; copilot=$false; copilotOpen=$false }
$rows = Get-CimInstance Win32_Process -Filter $filter -Property Name,ProcessId,CommandLine
foreach ($row in $rows) {
  $app = $apps[$row.Name]
  if (!$app) { continue }
  $expected = if ($app -in 'codex','copilot') { $env:COMPANION_AI_PROXY } else { $env:COMPANION_MAIN_PROXY }
  $helper = $false
  $matched = $false
  $disabled = $false
  foreach ($token in [regex]::Matches([string]$row.CommandLine, '(?:"[^"]*"|[^\s"])+')) {
    $arg = $token.Value.Replace('"','')
    if ($arg -eq '--') { break }
    if ($arg -match '^--type(?:=|$)') { $helper = $true; break }
    if ($arg -eq '--no-proxy-server') { $disabled = $true }
    if ($app -eq 'copilot') {
      if ($arg -match '^--(user-data-dir|profile-directory|guest|inprivate|incognito)(=|$)') { $helper = $true; break }
      if ($arg -match '^--(no-proxy-server|proxy-auto-detect|proxy-pac-url|proxy-bypass-list)(=|$)') { $disabled = $true }
    }
    if ($arg -match '^--proxy-server=(.*)$') {
      $matched = $expected -and ($Matches[1] -eq $expected -or $Matches[1] -eq ($expected + '/'))
    }
  }
  if ($helper) { continue }
  if ($app -eq 'codex') { $result.codexOpen = $true }
  if ($app -eq 'copilot') { $result.copilotOpen = $true }
  if (!$matched -or $disabled) { continue }
  $result[$app] = $true
  if (!$result.focused -and $env:COMPANION_FOCUS_APP -eq $app) {
    try {
      $shell = New-Object -ComObject WScript.Shell
      $result.focused = [bool]$shell.AppActivate([int]$row.ProcessId)
    } catch { $result.focused = $false }
  }
}
ConvertTo-Json -InputObject $result -Compress
`;
const encoded = Buffer.from(script, 'utf16le').toString('base64');

async function appStatus({ main, ai, focus }, execute = run) {
  const env = {
    ...process.env,
    COMPANION_MAIN_PROXY: proxyEnvironment({}, main).HTTP_PROXY || '',
    COMPANION_AI_PROXY: proxyEnvironment({}, ai).HTTP_PROXY || '',
    COMPANION_FOCUS_APP: ['codex', 'vscode', 'discord'].includes(focus) ? focus : ''
  };
  try {
    const { stdout } = await execute(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      env, windowsHide: true, timeout: 6000, maxBuffer: 16384
    });
    const result = JSON.parse(stdout);
    if (keys.every(key => typeof result?.[key] === 'boolean')) {
      return Object.fromEntries(keys.map(key => [key, result[key]]));
    }
  } catch { /* Raw process errors can contain the entire invocation. */ }
  throw new Error('Не удалось проверить состояние приложений.');
}

module.exports = { appStatus };
