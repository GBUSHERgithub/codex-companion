'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const serviceName = 'CompanionDiscordVoice';
const sc = 'C:\\Windows\\System32\\sc.exe';
const executable = 'C:\\Program Files\\Companion Discord Voice\\CompanionDiscordVoice.exe';
const serviceHash = '459C8A4BAB2A31AC8ABE3BEB328D38CE22DFC772EF806B961DBB3F735116898C';
const setupHash = '9B78D7093CF6ADBF1239BCB09DDA4BD33CF5F0340A930BD86DD943A0FA4D8E26';
const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

function problem(code) {
  const issues = {
    1060: ['Служба не установлена', 'Для восстановления нужны права администратора Windows.', true],
    2: ['Нет файла службы', 'Компаньон восстановит файл. Понадобится подтверждение Windows.', true],
    3: ['Нет папки службы', 'Компаньон восстановит папку. Понадобится подтверждение Windows.', true],
    5: ['Доступ запрещён', 'Windows не разрешила доступ к службе. Проверь права учётной записи.'],
    1058: ['Служба отключена', 'В службах Windows выбери для «Голос Discord» тип запуска «Вручную».'],
    1072: ['Служба удаляется', 'Ждём завершения операции Windows. Компаньон проверит службу снова.'],
    13: ['Файлы отличаются', 'Проверка службы не пройдена. Замена неизвестных файлов запрещена.'],
    577: ['Запуск заблокирован', 'Windows не разрешила запустить файл службы. Проверь журнал защиты Windows.'],
  };
  const [title, message, repairable = false] = issues[code] ||
    ['Сбой проверки', 'Не удалось проверить службу. Повторим автоматически.'];
  return {code, title, message, repairable, busy:false};
}

// Query configuration even when the file exists. A stopped on-demand service is healthy.
// The labels in sc.exe output are localized, but the path and start type are ASCII.
async function probeService(command = run, files = fs.promises) {
  let stdout;
  try {
    ({stdout} = await command(sc, ['qc', serviceName], { windowsHide:true, timeout:5000 }));
  } catch (e) {
    return problem(Number.isInteger(e.code) ? e.code : -1);
  }
  if (!stdout.toLowerCase().includes('"' + executable.toLowerCase() + '"')) return problem(13);
  if (/:\s*4\s+DISABLED\b/i.test(stdout)) return problem(1058);
  try {
    const stat = await files.lstat(executable);
    if (!stat.isFile() || stat.size !== 15360) return problem(13);
    const hash = crypto.createHash('sha256').update(await files.readFile(executable)).digest('hex');
    return hash.toUpperCase() === serviceHash ? null : problem(13);
  } catch (e) {
    return problem(e.code === 'ENOENT' ? 2 : e.code === 'EACCES' || e.code === 'EPERM' ? 5 : -1);
  }
}

// Only run the bundled, pinned installer, hold a read lock from verification through
// process exit, and never interpolate a renderer-provided string into the command.
const script = [
  "$ErrorActionPreference='Stop'",
  'try {',
  '  $file=[IO.File]::OpenRead($env:COMPANION_VOICE_SETUP)',
  '  try {',
  '    $sha=[Security.Cryptography.SHA256]::Create()',
  "    $pin=[BitConverter]::ToString($sha.ComputeHash($file)).Replace('-','')",
  "    if($pin -ne '" + setupHash + "'){exit 13}",
  '    $info=New-Object System.Diagnostics.ProcessStartInfo',
  '    $info.FileName=$env:COMPANION_VOICE_SETUP',
  '    $info.WorkingDirectory=[Environment]::SystemDirectory',
  "    $info.Arguments='/repair'",
  "    $info.UseShellExecute=$true",
  "    $info.Verb='runas'",
  '    $p=[Diagnostics.Process]::Start($info)',
  '    $p.WaitForExit()',
  '    exit $p.ExitCode',
  '  } finally { $file.Dispose() }',
  '} catch {',
  '  $why=$_.Exception.GetBaseException()',
  '  if ($why -is [ComponentModel.Win32Exception]) { exit $why.NativeErrorCode }',
  '  exit 1',
  '}'
].join('\n');

async function runRepair(resources, command = run) {
  const setup = path.join(resources, 'CompanionVoiceSetup.exe');
  try {
    const attr = await fs.promises.lstat(setup);
    if (!attr.isFile() || attr.size > 1024*1024) return 13;
    const pin = crypto.createHash('sha256').update(await fs.promises.readFile(setup)).digest('hex');
    if (pin.toUpperCase() !== setupHash) return 13;
    await command(ps, ['-NoLogo','-NoProfile','-NonInteractive','-Command',script], {
      windowsHide:true, timeout:150000, cwd:'C:\\Windows\\System32',
      env:{ ...process.env, COMPANION_VOICE_SETUP:setup }
    });
    return 0;
  } catch (e) {
    return Number.isInteger(e.code) ? e.code : e.code === 'ENOENT' ? 13 : 1;
  }
}

function repairMessage(code) {
  switch (code) {
    case 1223: return 'Восстановление отменено. Можно повторить попытку.';
    case 5: case 740: return 'Для восстановления нужны права администратора Windows.';
    case 13: return 'Проверка файлов или прав не пройдена. Проверь установщик и папку службы.';
    case 1056: return 'Служба занята. Повтори попытку после звонка.';
    case 0: return 'Windows ещё не подтвердила установку. Проверим снова автоматически.';
    default: return 'Не удалось восстановить службу. Код Windows ' + code + '.';
  }
}
module.exports = { probeService, runRepair, problem, repairMessage, sc, serviceName };
