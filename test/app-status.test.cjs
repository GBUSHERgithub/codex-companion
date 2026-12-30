'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { appStatus } = require('../src/app-status.cjs');

const main = 'http://127.0.0.1:18899';
const ai = 'http://127.0.0.1:18900';
const off = { codex: false, vscode: false, discord: false, focused: false, codexOpen: false, copilot:false, copilotOpen:false };

test('one hidden process returns only booleans and receives validated routes separately', async () => {
  let calls = 0;
  const value = await appStatus({ main: main + '/', ai, focus: 'other' }, async (program, args, options) => {
    calls++;
    assert.match(program, /powershell\.exe$/i);
    assert.equal(options.windowsHide, true);
    assert.equal(options.env.COMPANION_MAIN_PROXY, main);
    assert.equal(options.env.COMPANION_AI_PROXY, ai);
    assert.equal(options.env.COMPANION_FOCUS_APP, '');
    assert.ok(options.timeout < 7000);
    return { stdout: JSON.stringify({ ...off, secret: 'redacted' }) };
  });
  assert.deepEqual(value, off);
  assert.equal(calls, 1);
});

test('timeout and invalid output never look like closed apps and do not expose process data', async () => {
  for (const run of [
    async () => { throw new Error('secret data'); },
    async () => ({ stdout: 'secret data' }),
    async () => ({ stdout: '{"codex":true}' }),
    async () => ({ stdout: JSON.stringify({ ...off, codex: 'false' }) })
  ]) {
    await assert.rejects(appStatus({ main, ai }, run), { message: 'Не удалось проверить состояние приложений.' });
  }
});

// Exercise the real matching and focus logic against synthetic rows. The
// substitute COM object records success only for the expected process ID.
function fixture(rows, expectedPid = -1) {
  return (program, args, options) => {
    const stub = String.raw`
function Get-CimInstance {
  param($ClassName, $Filter, $Property)
  if ($Filter -notmatch 'SessionId=\d+') { throw 'session' }
  ConvertFrom-Json -InputObject $env:TEST_APP_ROWS
}
function New-Object {
  param($ComObject)
  if ($ComObject -ne 'WScript.Shell') { throw 'shell' }
  $value = [PSCustomObject]@{}
  Add-Member -InputObject $value -MemberType ScriptMethod -Name AppActivate -Value {
    param([int]$number)
    if ($number -ne [int]$env:TEST_APP_PID) { exit 23 }
    return $true
  }
  return $value
}
`;
    const source = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    const encoded = Buffer.from(stub + source, 'utf16le').toString('base64');
    const env = { ...options.env, TEST_APP_ROWS: JSON.stringify(rows), TEST_APP_PID: String(expectedPid) };
    return promisify(execFile)(program, [...args.slice(0, -1), encoded], { ...options, env });
  };
}

const windows = { skip: process.platform !== 'win32' };
const row = (Name, ProcessId, switches) => ({ Name, ProcessId, CommandLine: '"C:\\Program Files\\' + Name + '" ' + switches });

test('only roots with the correct route match and focus selects the proxied Code profile', windows, async () => {
  const rows = [
    row('ChatGPT.exe', 1, '--proxy-server=' + ai),
    row('Code.exe', 2, '--proxy-server=' + ai),
    row('Code.exe', 3, '--type=renderer --proxy-server=' + main),
    row('Code.exe', 4, '--proxy-server="' + main + '/"'),
    row('Discord.exe', 5, '"--proxy-server=' + main + '"')
  ];
  assert.deepEqual(await appStatus({ main, ai, focus: 'vscode' }, fixture(rows, 4)), {
    ...off, codex: true, vscode: true, discord: true, focused: true, codexOpen: true
  });
});

test('unproxied Codex remains open, helper processes, other routes and partial matches are ignored', windows, async () => {
  const rows = [
    row('ChatGPT.exe', 1, '--proxy-server=' + main),
    row('ChatGPT.exe', 2, '--proxy-server=' + ai + ' "--type=gpu-process"'),
    row('ChatGPT.exe', 3, '--proxy-server=' + ai + '1'),
    row('Code.exe', 4, '--proxy-server=' + main + ' --no-proxy-server'),
    row('Discord.exe', 5, '--proxy-server=' + ai),
    row('Discord.exe', 6, '-- --proxy-server=' + main),
    row('Discord.exe', 7, '"filename --proxy-server=' + main + '"')
  ];
  assert.deepEqual(await appStatus({ main, ai, focus: 'codex' }, fixture(rows)), { ...off, codexOpen: true });
});

test('Copilot app indicator needs a real root with the AI proxy', windows, async () => {
  const rows=[row('copilotapp.exe',1,'--type=renderer --proxy-server='+ai),row('copilotapp.exe',2,'--proxy-server='+main)];
  rows.push(row('copilotapp.exe',3,'--profile-directory=other --proxy-server='+ai));
  rows.push(row('copilotapp.exe',4,'--proxy-auto-detect --proxy-server='+ai));
  assert.deepEqual(await appStatus({main,ai},fixture(rows)),{...off,copilotOpen:true});
  rows[1]=row('copilotapp.exe',2,'--proxy-server='+ai+' ms-copilot:');
  assert.deepEqual(await appStatus({main,ai},fixture(rows)),{...off,copilotOpen:true,copilot:true});
});

test('background polling does not focus, a renderer alone is not an open Codex', windows, async () => {
  const rows = [row('ChatGPT.exe', 1, '--type=utility'), row('Discord.exe', 2, '--proxy-server=' + main)];
  assert.deepEqual(await appStatus({ main, ai }, fixture(rows)), { ...off, discord: true });
});
