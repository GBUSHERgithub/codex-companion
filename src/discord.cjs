'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { proxyEnvironment } = require('./codex.cjs');
const run = promisify(execFile);

async function findDiscord(env = process.env) {
  // Start the installed client directly. The updater does not reliably forward Chromium switches.
  if (!env.LOCALAPPDATA || !path.isAbsolute(env.LOCALAPPDATA)) throw new Error('Папка приложений Windows недоступна.');
  const root = path.join(env.LOCALAPPDATA, 'Discord');
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const versions = entries.filter(d => d.isDirectory() && /^app-\d+\.\d+\.\d+$/i.test(d.name))
    .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
  for (const dir of versions) {
    const file = path.join(root, dir.name, 'Discord.exe');
    if ((await fs.lstat(file).catch(() => null))?.isFile()) return file;
  }
  throw new Error('Не нашёл Discord. Установи обычную версию Discord для Windows.');
}

async function discordStatus(proxyUrl, signal) {
  // Only return a status. No command lines or account data leave PowerShell.
  const powershell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$active = @(Get-CimInstance Win32_Process -Filter \"Name = 'Discord.exe'\" | Where-Object { $_.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId -and $_.CommandLine -notmatch '(?:^|\\s)--type=' })",
    "if (!$active.Count) { 'closed'; exit }",
    "$switch = '(?:^|[\\s\"])--proxy-server=' + [Regex]::Escape($env:COMPANION_PROXY_CHECK) + '(?:[\\s\"]|$)'",
    "if (@($active | Where-Object { $_.CommandLine -notmatch $switch }).Count) { 'other' } else { 'proxied' }"
  ].join('\n');
  try {
    const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, COMPANION_PROXY_CHECK: proxyUrl }, windowsHide: true, signal, timeout: 8000, maxBuffer: 4096
    });
    const status = stdout.trim();
    if (['closed', 'other', 'proxied'].includes(status)) return status;
  } catch { signal?.throwIfAborted(); }
  throw new Error('Не удалось проверить, запущен ли Discord. Повтори попытку.');
}

async function launchDiscord({ executable, proxyUrl, signal, background = false, confirmRestart,
  environment = process.env, check = discordStatus, start = spawn }) {
  if (!proxyUrl) throw new Error('Для запуска Discord нужен прокси Компаньона.');
  const env = proxyEnvironment(environment, proxyUrl);
  const proxy = env.HTTPS_PROXY;
  for (const key of Object.keys(env)) {
    if (['electron_run_as_node', 'electron_crash_reporter_process_type', 'breakpad_dump_location',
      'chrome_crashpad_pipe_name', 'crashpad_handler_pid'].includes(key.toLowerCase())) delete env[key];
  }
  signal?.throwIfAborted();
  let status = await check(proxy, signal);
  signal?.throwIfAborted();
  if (status === 'other') {
    // A second instance cannot change the first one's proxy. Never terminate an active call.
    if (!background && confirmRestart && await confirmRestart()) {
      signal?.throwIfAborted();
      status = await check(proxy, signal);
    }
    if (status === 'other') throw new Error('Discord уже открыт без прокси Компаньона. Выйди из Discord через значок у часов и нажми «Открыть Discord».');
  }
  if (status === 'proxied' && background) return { alreadyOpen: true };
  signal?.throwIfAborted();
  const args = ['--proxy-server=' + proxy];
  if (background) args.push('--start-inactive');
  try {
    const child = start(executable, args, { env, cwd: path.dirname(executable), detached: true, shell: false, stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    return { pid: child.pid };
  } catch (error) { throw new Error('Не удалось запустить Discord. Проверь установку приложения.', { cause: error }); }
}

module.exports = { findDiscord, launchDiscord, discordStatus };
