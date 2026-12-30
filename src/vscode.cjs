'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { proxyEnvironment } = require('./codex.cjs');

async function findVSCode(env = process.env) {
  const programRoots = [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'), env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']];
  const candidates = programRoots.filter(Boolean).map(root => path.join(root, 'Microsoft VS Code', 'Code.exe'));
  for (const entry of (env.Path || env.PATH || '').split(path.delimiter)) {
    const folder = entry.trim().replace(/^"|"$/g, '');
    if (!path.isAbsolute(folder)) continue;
    candidates.push(path.join(folder, 'Code.exe'));
    if (path.basename(folder).toLowerCase() === 'bin') candidates.push(path.join(folder, '..', 'Code.exe'));
  }
  for (const candidate of new Set(candidates)) {
    if (path.isAbsolute(candidate) && (await fs.stat(candidate).catch(() => null))?.isFile()) return candidate;
  }
  throw new Error('VS Code не найден. Установи Visual Studio Code для Windows.');
}

async function launchVSCode({ executable, proxyUrl, userData, signal, environment = process.env, home = os.homedir(), bypassCorporate = false }) {
  if (!proxyUrl) throw new Error('Подключи прокси, чтобы открыть VS Code.');
  const env = proxyEnvironment(environment, proxyUrl, bypassCorporate);
  for (const key of Object.keys(env)) {
    if (['electron_run_as_node', 'vscode_ipc_hook_cli', 'vscode_portable'].includes(key.toLowerCase())) delete env[key];
  }
  const userFolder = path.join(userData, 'User');
  await fs.mkdir(userFolder, { recursive: true });
  await fs.writeFile(path.join(userFolder, 'settings.json'), '{\n  "chatgpt.openOnStartup": true\n}\n', { flag: 'wx' })
    .catch(error => { if (error.code !== 'EEXIST') throw error; });
  signal?.throwIfAborted();
  const args = ['--user-data-dir', userData, '--extensions-dir', path.join(home, '.vscode', 'extensions'),
    `--proxy-server=${env.HTTPS_PROXY}`, require("./network-policy.cjs").bypass];
  const child = spawn(executable, args, { env, detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', error => reject(new Error('Не удалось открыть VS Code.', { cause: error })));
  });
  child.unref();
  return { pid: child.pid };
}

module.exports = { findVSCode, launchVSCode };
