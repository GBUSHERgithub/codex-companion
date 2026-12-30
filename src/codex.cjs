'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const MAX_OUTPUT = 1024 * 1024;
const MAX_DIAGNOSTIC_STDERR = 16 * 1024;
const DESKTOP_PARENT_ENV = new Set(['breakpad_dump_location', 'chrome_crashpad_pipe_name', 'crashpad_handler_pid',
  'electron_crash_reporter_process_type', '__cfbundleidentifier', 'electron_run_as_node']);
const LEGACY_DESKTOP = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1002.7124.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe';

class CodexError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CodexError';
    this.code = code;
  }
}

const failure = (code, message) => new CodexError(code, message);
function stageFailure(code, message, stage) {
  const error = failure(code, `${message} (${stage}; ${code}). Подробности — в журнале.`);
  error.stage = stage;
  return error;
}
const cancelled = () => failure('OPERATION_CANCELLED', 'Операция отменена.');
function checkCancelled(signal) { if (signal?.aborted) throw cancelled(); }
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const winPath = value => typeof value === 'string' ? path.win32.normalize(value).toLowerCase() : '';
const isPackageDesktop = value => /\\windowsapps\\openai\.codex_[^\\]+\\app\\chatgpt\.exe$/i.test(value || '');
// Start the registered App execution alias, never a bare WindowsApps binary.
// CreateProcess resolves the alias while preserving per-process environment and flags.
const family = 'OpenAI.Codex_2p2nqsd0c76g0';
const desktopAlias = 'chatgpt-desktop.exe';
const resolveAliasScript = String.raw`
  $pkg = Get-AppxPackage -Name OpenAI.Codex | Where-Object { $_.PackageFamilyName -eq '${family}' } |
    Sort-Object Version -Descending | Select-Object -First 1
  if (!$pkg -or $pkg.Status -ne 'Ok') { return }
  $manifest = Get-AppxPackageManifest -Package $pkg.PackageFullName
  $entry = $manifest.Package.Applications.Application | Where-Object { $_.Id -eq 'App' }
  if (!$entry -or $entry.Executable.Replace('/','\') -ne 'app\ChatGPT.exe') { return }
  $aliases = @($entry.Extensions.Extension | Where-Object { $_.Category -eq 'windows.appExecutionAlias' } |
      ForEach-Object { $_.AppExecutionAlias.ExecutionAlias.Alias })
  if ($aliases -notcontains '${desktopAlias}') { return }
  $file = Join-Path $env:LOCALAPPDATA '${path.win32.join("Microsoft", "WindowsApps", family, desktopAlias)}'
  $item = Get-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
  if (!$item -or $item.PSIsContainer -or !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
  [pscustomobject]@{
    desktop = Join-Path $pkg.InstallLocation 'app\ChatGPT.exe'
    aliasPath = $item.FullName
    packageName = $pkg.PackageFullName
  } | ConvertTo-Json -Compress
`;
const verifyIdentityScript = String.raw`
  $expected = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class CompanionPackage {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
  public static extern int GetPackageFullName(IntPtr process, ref uint length, StringBuilder name);
}
'@
  $id = [int]$expected.pid
  $process = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (!$process) { return }
  try {
    [uint32]$size = 1024
    $name = New-Object Text.StringBuilder 1024
    $rc = [CompanionPackage]::GetPackageFullName($process.Handle, [ref]$size, $name)
    if ($rc -ne 0 -or $name.ToString() -ne $expected.packageName) { 'identity'; return }
    $row = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
    if (!$row -or $row.ExecutablePath -ne $expected.desktop -or !$row.CommandLine -or $process.HasExited) { return }
    if ($expected.proxy -and ($row.CommandLine.Replace('"','').Split(' ') -notcontains ('--proxy-server=' + $expected.proxy))) { 'proxy'; return }
    'ok'
  } finally { $process.Dispose() }
`;
const validStartedTicks = value => typeof value === 'string' && /^[1-9][0-9]{17,18}$/.test(value);
// Use one Windows API at both reads. Keep Int64 ticks as text through JSON/JS.
const processIdentityScript = `function Get-ProcessStartedTicks($process) {
  return $process.StartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture)
}`;

function encodeProcessTargets(targets) {
  const batch = {
    schemaVersion: 1,
    targets: targets.map(({ pid, path: executablePath, startedTicks, isRoot }) => ({ pid, path: executablePath, startedTicks, isRoot })),
  };
  return Buffer.from(JSON.stringify(batch), 'utf8').toString('base64');
}

function processTargetsScript() {
  // Read data through stdin so the Windows command line stays a fixed size.
  // ASCII base64 preserves UTF-8 paths regardless of the Windows console code page.
  // Windows PowerShell 5.1 emits a top-level JSON array as ONE pipeline item.
  // An object envelope + direct property assignment avoids @(...)-nesting it.
  return `$batch = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())));
    if ($batch.schemaVersion -ne 1 -or $batch.targets -isnot [Array]) { throw 'Invalid process batch' }
    $targets = $batch.targets;`;
}

function diagnosticStderr(buffer) {
  // PowerShell can serialize stderr as CLIXML when invoked with EncodedCommand.
  let text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  if (text.includes('<Objs')) {
    const errors = [...text.matchAll(/<S\b[^>]*\bS="Error"[^>]*>([\s\S]*?)<\/S>/g)];
    if (errors.length) text = errors.map(match => match[1]).join('\n');
  }
  return text.replace(/_x([0-9a-f]{4})_/gi, (_match, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/(-EncodedCommand\s+)[A-Za-z0-9+/=]+/gi, '$1[omitted]')
    .replace(/[A-Za-z0-9+/=]{160,}/g, '[long encoded value omitted]')
    .slice(0, MAX_DIAGNOSTIC_STDERR);
}

function proxyEnvironment(base, proxyUrl) {
  const result = { ...base };
  if (!proxyUrl) return result;
  let url;
  try { url = new URL(proxyUrl); } catch { throw failure('INVALID_PROXY', 'Неверный адрес локального прокси.'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw failure('INVALID_PROXY', 'Ожидается локальный HTTP-прокси без пароля в адресе.');
  }
  for (const key of Object.keys(result)) {
    if (['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'node_use_env_proxy'].includes(key.toLowerCase())) delete result[key];
  }
  const proxy = url.origin;
  return Object.assign(result, {
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
    NO_PROXY: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1',
  });
}

function normalizeWindow(value) {
  if (value == null) return null;
  if (!record(value)) throw failure('INVALID_USAGE', 'Codex вернул неподдерживаемый формат лимитов.');
  if (value.usedPercent == null) return null;
  if (typeof value.usedPercent !== 'number' || !Number.isFinite(value.usedPercent)) {
    throw failure('INVALID_USAGE', 'Codex вернул неподдерживаемый формат лимитов.');
  }
  const usedPercent = Math.max(0, Math.min(100, value.usedPercent));
  return {
    remaining: 100 - usedPercent,
    usedPercent,
    windowMinutes: Number.isInteger(value.windowDurationMins) && value.windowDurationMins > 0 ? value.windowDurationMins : null,
    resetsAt: Number.isFinite(value.resetsAt) && value.resetsAt >= 0 ? value.resetsAt : null,
  };
}

function normalizeUsage(result, fetchedAt = new Date().toISOString()) {
  if (!record(result)) throw failure('INVALID_USAGE', 'Codex вернул неподдерживаемый формат лимитов.');
  const map = record(result.rateLimitsByLimitId) ? result.rateLimitsByLimitId : null;
  let entries = map ? Object.entries(map) : [];
  if (!entries.length && record(result.rateLimits)) entries = [[result.rateLimits.limitId || 'codex', result.rateLimits]];
  if (!entries.length) throw failure('USAGE_UNAVAILABLE', 'Лимиты пока недоступны. Проверьте вход в Codex.');
  const buckets = entries.map(([key, value]) => {
    if (!record(value) || typeof key !== 'string') throw failure('INVALID_USAGE', 'Codex вернул неподдерживаемый формат лимитов.');
    return {
      id: key.slice(0, 160),
      name: typeof value.limitName === 'string' && value.limitName.trim() ? value.limitName.slice(0, 160) : key.slice(0, 160),
      primary: normalizeWindow(value.primary),
      secondary: normalizeWindow(value.secondary),
    };
  });
  buckets.sort((a, b) => a.id === 'codex' ? (b.id === 'codex' ? 0 : -1) : b.id === 'codex' ? 1 : a.id.localeCompare(b.id));
  return { buckets, fetchedAt };
}

// Select only the chosen Store GUI and its descendants from one process snapshot.
function selectOwnedProcesses(processes, desktopPath) {
  if (!isPackageDesktop(desktopPath)) return [];
  const roots = processes.filter(item => item.pid > 0 && winPath(item.path) === winPath(desktopPath));
  const byPid = new Map(processes.map(item => [item.pid, item]));
  const depths = new Map(roots.map(item => [item.pid, 0]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of processes) {
      if (item.pid > 0 && !depths.has(item.pid) && depths.has(item.parentPid)) {
        // A stale parent PID may now belong to a newer Codex process.
        const parent = byPid.get(item.parentPid);
        if (validStartedTicks(item.startedTicks) && validStartedTicks(parent?.startedTicks) &&
            BigInt(item.startedTicks) < BigInt(parent.startedTicks)) continue;
        depths.set(item.pid, depths.get(item.parentPid) + 1);
        changed = true;
      }
    }
  }
  return processes.filter(item => depths.has(item.pid))
    .map(item => ({ ...item, isRoot: depths.get(item.pid) === 0, depth: depths.get(item.pid) }))
    .sort((a, b) => b.depth - a.depth);
}

function createBackend(dependencies = {}) {
  const io = dependencies.fs || fs;
  const start = dependencies.spawn || spawn;
  const platform = dependencies.platform || process.platform;
  const environment = dependencies.env || process.env;
  const clock = dependencies.now || (() => new Date().toISOString());
  const writeLog = typeof dependencies.log === 'function' ? dependencies.log : () => {};
  const log = (stage, event, details = {}) => {
    try { writeLog({ component: 'codex', stage, event, ...details }); } catch {}
  };

  async function exists(file) {
    if (!file || typeof file !== 'string') return false;
    try { return (await io.stat(file)).isFile(); } catch { return false; }
  }

  async function stopOwnedChild(child) {
    if (!child || !child.pid || child.exitCode != null || child.signalCode != null) return;
    if (platform === 'win32') {
      // The PID belongs to the helper we just spawned, never the desktop app.
      await new Promise(resolve => {
        let killer;
        const timer = setTimeout(() => { try { killer?.kill(); } catch {} resolve(); }, 1800);
        const done = () => { clearTimeout(timer); resolve(); };
        try {
          const taskkill = environment.SystemRoot ? path.win32.join(environment.SystemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
          killer = start(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' });
          killer.once('error', done);
          killer.once('close', done);
        } catch { done(); }
      });
    }
    if (child.exitCode == null && child.signalCode == null) {
      try { child.kill('SIGTERM'); } catch {}
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          if (child.exitCode == null && child.signalCode == null) { try { child.kill('SIGKILL'); } catch {} }
          resolve();
        }, 250);
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
    }
  }

  function capture(executable, args, { timeoutMs = 6000, signal, stage = 'check-cli', powershellStderr = false, input } = {}) {
    checkCancelled(signal);
    const startedAt = Date.now();
    log(stage, 'started', { executable: path.win32.basename(executable),
      ...(input !== undefined ? { inputBytes: Buffer.byteLength(input), argumentChars: args.join(' ').length } : {}) });
    return new Promise((resolve, reject) => {
      let child, settled = false, length = 0, stderrLength = 0, diagnosticLength = 0, exitCode = null, systemErrorCode = null;
      const chunks = [], diagnosticChunks = [];
      const finish = async (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        child?.stdin?.destroy();
        await stopOwnedChild(child);
        const details = { durationMs: Date.now() - startedAt, exitCode, errorCode: error?.code || null, systemErrorCode, stdoutBytes: length, stderrBytes: stderrLength };
        if (powershellStderr && diagnosticLength) {
          details.stderr = diagnosticStderr(Buffer.concat(diagnosticChunks));
          details.stderrTruncated = stderrLength > diagnosticLength;
        }
        log(stage, error ? 'failed' : 'completed', details);
        if (error) reject(error); else resolve(value);
      };
      const timer = setTimeout(() => finish(stageFailure('PROCESS_TIMEOUT', 'Служебная команда Codex не ответила вовремя', stage)), timeoutMs);
      const onAbort = () => { void finish(cancelled()); };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      try {
        child = start(executable, args, { windowsHide: true, shell: false, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: { ...environment } });
        child.stdout.on('data', chunk => {
          if (settled) return;
          length += chunk.length;
          if (length > MAX_OUTPUT) return void finish(stageFailure('OUTPUT_LIMIT', 'Слишком большой служебный ответ Codex', stage));
          chunks.push(chunk);
        });
        child.stderr.on('data', chunk => {
          if (settled) return;
          stderrLength += chunk.length;
          if (powershellStderr && diagnosticLength < MAX_DIAGNOSTIC_STDERR) {
            const bytes = Buffer.from(chunk).subarray(0, MAX_DIAGNOSTIC_STDERR - diagnosticLength);
            diagnosticChunks.push(bytes);
            diagnosticLength += bytes.length;
          }
          if (stderrLength > MAX_OUTPUT) void finish(stageFailure('OUTPUT_LIMIT', 'Слишком большой служебный ответ Codex', stage));
        });
        child.once('error', error => {
          systemErrorCode = /^[A-Z0-9_]{1,40}$/.test(error.code || '') ? error.code : null;
          void finish(stageFailure('PROCESS_FAILED', 'Не удалось выполнить служебную команду Codex', stage));
        });
        child.once('close', code => {
          exitCode = Number.isInteger(code) ? code : null;
          void finish(code === 0 ? null : stageFailure('PROCESS_FAILED', 'Не удалось выполнить служебную команду Codex', stage), Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
        });
        if (input !== undefined) {
          child.stdin.on('error', error => {
            if (settled) return;
            systemErrorCode = /^[A-Z0-9_]{1,40}$/.test(error.code || '') ? error.code : null;
            void finish(stageFailure('PROCESS_INPUT_FAILED', 'Не удалось передать данные служебной команде Codex', stage));
          });
          // EOF is required: the PowerShell decoder reads the complete batch.
          child.stdin.end(input, 'ascii');
        }
      } catch (error) {
        systemErrorCode = /^[A-Z0-9_]{1,40}$/.test(error.code || '') ? error.code : null;
        void finish(stageFailure('PROCESS_FAILED', 'Не удалось выполнить служебную команду Codex', stage));
      }
    });
  }

  async function powershell(stage, script, timeoutMs, signal, input) {
    const prefix = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); ";
    const encoded = Buffer.from(prefix + script, 'utf16le').toString('base64');
    const executable = environment.SystemRoot ? path.win32.join(environment.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
    return capture(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { timeoutMs, signal, stage, powershellStderr: true, input });
  }

  async function processSnapshot(signal, stage = 'process-snapshot') {
    const json = await powershell(stage, `${processIdentityScript}
    $processHandles = @{};
    try {
      # Hold identity before reading CIM ancestry. If this process exits during
      # CIM enumeration, omit it rather than combining a reused PID with an old parent.
      Get-Process | ForEach-Object {
        $candidate = $_;
        try { $handle = $candidate.Handle; $processHandles[[int]$candidate.Id] = $candidate }
        catch { $candidate.Dispose() }
      };
      $items = @(Get-CimInstance Win32_Process -Property Name,ProcessId,ParentProcessId,ExecutablePath | ForEach-Object {
        $entryName = $null; $entryPath = $null; $entryStartedTicks = '';
        try { $entryPid = [int]$_.ProcessId; $entryParent = [int]$_.ParentProcessId } catch { return }
        try { $entryName = [string]$_.Name } catch {}
        try { $entryPath = [string]$_.ExecutablePath } catch {}
        $entryProcess = $processHandles[$entryPid];
        if ($entryProcess) {
          try {
            if ($entryProcess.HasExited) { return }
            $entryStartedTicks = Get-ProcessStartedTicks $entryProcess;
            # Read the root path through the same API used by the stop guard, too.
            try { $modulePath = $entryProcess.MainModule.FileName; if ($modulePath) { $entryPath = $modulePath } } catch {}
          } catch {}
        }
        [PSCustomObject]@{pid=$entryPid;parentPid=$entryParent;name=$entryName;path=$entryPath;startedTicks=$entryStartedTicks}
      }); ConvertTo-Json -InputObject $items -Compress
    } finally { foreach ($heldProcess in $processHandles.Values) { $heldProcess.Dispose() } }`, 8000, signal);
    let items;
    try { items = JSON.parse(json); } catch {
      log(stage, 'invalid-response');
      throw stageFailure('PROCESS_DISCOVERY', 'Не удалось разобрать список процессов Codex', stage);
    }
    if (!Array.isArray(items)) {
      log(stage, 'invalid-response');
      throw stageFailure('PROCESS_DISCOVERY', 'Не удалось разобрать список процессов Codex', stage);
    }
    log(stage, 'snapshot', { processCount: items.length, identitySource: 'Process.StartTime.UtcTicks', unavailableStartTimes: items.filter(item => !validStartedTicks(item.startedTicks)).length });
    return items;
  }

  async function supportsAppServer(candidate) {
    if (!await exists(candidate)) return false;
    try { return /app-server|--listen/i.test(await capture(candidate, ['app-server', '--help'], { timeoutMs: 5000, stage: 'check-cli' })); } catch { return false; }
  }

  async function discoverCodex({ desktopPath = null, cliPath = null } = {}) {
    if (platform !== 'win32') throw failure('WINDOWS_REQUIRED', 'Поиск установленного Codex доступен в Windows.');
    if (desktopPath && !await exists(desktopPath)) throw failure('DESKTOP_NOT_FOUND', 'Выбранный файл приложения Codex не найден.');
    if (!desktopPath) {
      let packages = [];
      try {
        const value = JSON.parse(await powershell('discover-package', '$locations = @(Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -ExpandProperty InstallLocation); ConvertTo-Json -InputObject $locations -Compress'));
        packages = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
      } catch {}
      for (const location of packages) {
        if (typeof location !== 'string') continue;
        const candidate = path.win32.join(location, 'app', 'ChatGPT.exe');
        if (await exists(candidate)) { desktopPath = candidate; break; }
      }
      if (!desktopPath && await exists(LEGACY_DESKTOP)) desktopPath = LEGACY_DESKTOP;
    }
    if (cliPath) {
      if (!await supportsAppServer(cliPath)) throw failure('CLI_NOT_SUPPORTED', 'Выбранный codex.exe не поддерживает app-server.');
      return { desktopPath, cliPath };
    }
    const runtimeRoot = environment.LOCALAPPDATA ? path.win32.join(environment.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin') : null;
    const candidates = [];
    if (runtimeRoot) {
      try {
        for (const item of await processSnapshot()) {
          const relative = item.path ? path.win32.relative(runtimeRoot, item.path) : '';
          if (/^[^\\]+\\codex\.exe$/i.test(relative) && !relative.startsWith('..')) candidates.push(item.path);
        }
      } catch {}
      try {
        const installed = [];
        for (const entry of await io.readdir(runtimeRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const candidate = path.win32.join(runtimeRoot, entry.name, 'codex.exe');
          try { const stat = await io.stat(candidate); if (stat.isFile()) installed.push({ file: candidate, modified: stat.mtimeMs }); } catch {}
        }
        installed.sort((a, b) => b.modified - a.modified);
        candidates.push(...installed.map(item => item.file));
      } catch {}
    }
    if (desktopPath) {
      const resources = path.win32.join(path.win32.dirname(desktopPath), 'resources');
      candidates.push(path.win32.join(resources, 'codex.exe'), path.win32.join(resources, 'codex-cli', 'codex.exe'), path.win32.join(resources, 'codex-cli', 'bin', 'codex.exe'));
    }
    const seen = new Set();
    for (const candidate of candidates) {
      if (seen.has(winPath(candidate))) continue;
      seen.add(winPath(candidate));
      if (await supportsAppServer(candidate)) { cliPath = candidate; break; }
    }
    return { desktopPath, cliPath };
  }

  async function getDesktopAlias(desktopPath, signal) {
    let info;
    try {
      info = JSON.parse(await powershell('resolve-app-alias', resolveAliasScript, 10000, signal));
    } catch { checkCancelled(signal); }
    const local = environment.LOCALAPPDATA;
    if (!local || !record(info) || winPath(info.desktop) !== winPath(desktopPath) ||
        winPath(info.aliasPath) !== winPath(path.win32.join(local, 'Microsoft','WindowsApps',family,desktopAlias)) ||
        info.packageName !== path.win32.basename(path.win32.dirname(path.win32.dirname(desktopPath)))) {
      throw failure('DESKTOP_ALIAS_MISSING', 'Не найден системный псевдоним chatgpt-desktop.exe для этой версии ChatGPT. Проверь обновление приложения и его псевдонимы в Windows.');
    }
    return info;
  }
  async function verifyDesktop(info, pid, proxy, signal) {
    const input = Buffer.from(JSON.stringify({ pid, packageName: info.packageName, desktop: info.desktop, proxy })).toString('base64');
    const status = (await powershell('verify-package-identity', verifyIdentityScript, 12000, signal, input)).trim();
    if (status !== 'ok') {
      const reason = status === 'proxy' ? 'Не удалось подтвердить прокси ChatGPT' :
        status === 'identity' ? 'Windows запустила ChatGPT без ожидаемого идентификатора пакета' :
          'Не удалось подтвердить запуск пакетной версии ChatGPT';
      throw stageFailure('DESKTOP_IDENTITY_FAILED', reason, 'verify-package-identity');
    }
  }
  async function launchCodex({ desktopPath, proxyUrl, signal }) {
    checkCancelled(signal);
    if (platform !== 'win32') throw failure('WINDOWS_REQUIRED', 'Запуск Codex из этого приложения доступен в Windows.');
    if (!isPackageDesktop(desktopPath) || !await exists(desktopPath)) throw failure('DESKTOP_NOT_FOUND', 'Не найдено установленное приложение OpenAI.Codex.');
    checkCancelled(signal);
    const childEnvironment = proxyEnvironment(environment, proxyUrl);
    const removedEnvironmentKeys = Object.keys(childEnvironment).filter(key => DESKTOP_PARENT_ENV.has(key.toLowerCase()));
    for (const key of removedEnvironmentKeys) delete childEnvironment[key];
    // Resolve before selecting or stopping any running instance.
    const info = await getDesktopAlias(desktopPath, signal);
    checkCancelled(signal);
    const targets = selectOwnedProcesses(await processSnapshot(signal), desktopPath);
    checkCancelled(signal);
    log('stop-desktop', 'selected', { rootCount: targets.filter(item => item.isRoot).length, processCount: targets.length });
    if (targets.length) {
      if (targets.some(item => !validStartedTicks(item.startedTicks))) {
        const unavailable = targets.filter(item => !validStartedTicks(item.startedTicks));
        log('stop-desktop', 'metadata-unavailable', { affectedCount: unavailable.length, processIds: unavailable.map(item => item.pid) });
        throw stageFailure('RESTART_FAILED', 'Не удалось безопасно определить процессы Codex для перезапуска', 'stop-desktop');
      }
      // A fresh Process handle and start time prevent a reused PID from selecting another app.
      const stopJson = await powershell('stop-desktop', `${processIdentityScript}
        function Test-ExpectedProcessStillAlive($target) {
          $current = Get-Process -Id $target.pid -ErrorAction SilentlyContinue;
          if (-not $current) { return $false }
          try {
            if ($current.HasExited) { return $false }
            return [string]::Equals((Get-ProcessStartedTicks $current), $target.startedTicks, [StringComparison]::Ordinal);
          } catch {
            # Inability to inspect a live process is not proof that it disappeared.
            $latest = Get-Process -Id $target.pid -ErrorAction SilentlyContinue;
            if (-not $latest) { return $false }
            try { return -not $latest.HasExited } catch { return $true } finally { $latest.Dispose() }
          } finally { $current.Dispose() }
        }
        ${processTargetsScript()}
        $stopClock = [Diagnostics.Stopwatch]::StartNew();
        $results = @(foreach ($target in $targets) {
          $result = [ordered]@{pid=[int]$target.pid;outcome='unknown'};
          $p = $null;
          try {
            $p = Get-Process -Id $target.pid -ErrorAction SilentlyContinue;
            if (-not $p) { $result.outcome = 'already-exited'; continue }
            $handle = $p.Handle;
            if ($p.HasExited) { $result.outcome = 'already-exited'; continue }
            if (-not [string]::Equals((Get-ProcessStartedTicks $p), $target.startedTicks, [StringComparison]::Ordinal)) {
              $result.outcome = 'identity-changed'; continue
            }
            if ($target.isRoot -and $p.MainModule.FileName -ine $target.path) { $result.outcome = 'path-mismatch'; continue }
            Stop-Process -InputObject $p -Force -ErrorAction Stop;
            # All waits share an 8s budget, leaving time to return diagnostics
            # before the surrounding 15s command deadline.
            $waitMs = [int][Math]::Max(0, [Math]::Min(3000, 8000 - $stopClock.ElapsedMilliseconds));
            if (-not $p.WaitForExit($waitMs)) { $result.outcome = 'timeout'; continue }
            $result.outcome = 'stopped';
          } catch {
            $stopFailure = $_;
            if (-not (Test-ExpectedProcessStillAlive $target)) { $result.outcome = 'already-exited'; continue }
            $result.outcome = 'failed';
            $result.errorType = $stopFailure.Exception.GetType().FullName;
            $result.hresult = $stopFailure.Exception.HResult;
            $cause = $stopFailure.Exception;
            while ($cause) {
              if ($cause -is [ComponentModel.Win32Exception]) { $result.nativeErrorCode = $cause.NativeErrorCode; break }
              $cause = $cause.InnerException;
            }
          } finally {
            if ($p) { $p.Dispose() }
            [PSCustomObject]$result;
          }
        }); ConvertTo-Json -InputObject $results -Compress`, 15000, signal, encodeProcessTargets(targets));
      let stopResults;
      try { stopResults = JSON.parse(stopJson); } catch {}
      const outcomes = ['stopped', 'already-exited', 'identity-changed', 'path-mismatch', 'timeout', 'failed'];
      const targetIds = new Set(targets.map(item => item.pid));
      if (!Array.isArray(stopResults) || stopResults.length !== targets.length ||
          new Set(stopResults.map(item => item?.pid)).size !== targets.length ||
          stopResults.some(item => !record(item) || !targetIds.has(item.pid) || !outcomes.includes(item.outcome))) {
        log('stop-desktop', 'invalid-stop-report');
        throw stageFailure('RESTART_FAILED', 'Не удалось получить результат остановки Codex', 'stop-desktop');
      }
      for (const item of stopResults) {
        // Only allow known diagnostic fields; never log raw subprocess JSON.
        log('stop-desktop', 'process-result', {
          pid: item.pid, outcome: item.outcome,
          ...(typeof item.errorType === 'string' && /^[A-Za-z0-9_.]{1,160}$/.test(item.errorType) ? { errorType: item.errorType } : {}),
          ...(Number.isInteger(item.hresult) ? { hresult: item.hresult } : {}),
          ...(Number.isInteger(item.nativeErrorCode) ? { nativeErrorCode: item.nativeErrorCode } : {}),
        });
      }
      log('stop-desktop', 'summary', Object.fromEntries(outcomes.map(outcome => [outcome, stopResults.filter(item => item.outcome === outcome).length])));
      if (stopResults.some(item => ['failed', 'timeout'].includes(item.outcome))) {
        const denied = stopResults.some(item => item.nativeErrorCode === 5);
        throw stageFailure('RESTART_FAILED', denied ? 'Windows отказала в доступе при остановке Codex' : 'Не удалось завершить все выбранные процессы Codex', 'stop-desktop');
      }
      const remaining = selectOwnedProcesses(await processSnapshot(signal, 'verify-desktop-stopped'), desktopPath).filter(item => item.isRoot);
      checkCancelled(signal);
      if (remaining.length) {
        log('verify-desktop-stopped', 'still-running', { rootCount: remaining.length });
        throw stageFailure('RESTART_FAILED', 'Codex ещё работает; новый процесс не запущен', 'verify-desktop-stopped');
      }
    }
    checkCancelled(signal);
    const launchStartedAt = Date.now();
    log('launch-desktop', 'started', { restarted: targets.some(item => item.isRoot), windowsHide: false,
      workingDirectory: 'desktop-directory', removedEnvironmentKeys });
    const result = await new Promise((resolve, reject) => {
      let child;
      try {
        const args = proxyUrl ? [`--proxy-server=${childEnvironment.HTTP_PROXY}`] : [];
        // windowsHide sets SW_HIDE even for GUI executables on Windows. Only
        // PowerShell/CLI helpers should be hidden; the desktop needs a normal show state.
        child = start(info.aliasPath, args, { windowsHide: false, cwd: path.win32.dirname(desktopPath),
          shell: false, detached: true, stdio: 'ignore', env: childEnvironment });
        child.once('error', error => {
          log('launch-desktop', 'failed', { durationMs: Date.now() - launchStartedAt, errorCode: 'DESKTOP_START_FAILED', systemErrorCode: /^[A-Z0-9_]{1,40}$/.test(error.code || '') ? error.code : null });
          reject(stageFailure('DESKTOP_START_FAILED', 'Не удалось запустить Codex', 'launch-desktop'));
        });
        child.once('spawn', () => {
          child.unref();
          resolve({ pid: child.pid, restarted: targets.some(item => item.isRoot) });
        });
      } catch (error) {
        log('launch-desktop', 'failed', { durationMs: Date.now() - launchStartedAt, errorCode: 'DESKTOP_START_FAILED', systemErrorCode: /^[A-Z0-9_]{1,40}$/.test(error.code || '') ? error.code : null });
        reject(stageFailure('DESKTOP_START_FAILED', 'Не удалось запустить Codex', 'launch-desktop'));
      }
    });
    await verifyDesktop(info, result.pid, proxyUrl ? childEnvironment.HTTP_PROXY : null, signal);
    log('launch-desktop', 'completed', { durationMs: Date.now() - launchStartedAt, pid: result.pid, packageVerified: true });
    return result;
  }

  async function readUsage({ cliPath, proxyUrl, timeoutMs = 15000, signal }) {
    checkCancelled(signal);
    if (!await exists(cliPath)) throw failure('CLI_NOT_FOUND', 'Не найден codex.exe для чтения лимитов. Откройте Codex и повторите поиск.');
    checkCancelled(signal);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw failure('INVALID_TIMEOUT', 'Неверное время ожидания лимитов.');
    const childEnvironment = proxyEnvironment(environment, proxyUrl);
    const usageStartedAt = Date.now();
    log('read-usage', 'started');
    return new Promise((resolve, reject) => {
      let child, settled = false, phase = 'initialize', pending = '', total = 0, stderrTotal = 0, exitCode = null, systemErrorCode = null;
      const decoder = new StringDecoder('utf8');
      const finish = async (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        try { child?.stdin.end(); } catch {}
        await stopOwnedChild(child);
        log('read-usage', error ? 'failed' : 'completed', { durationMs: Date.now() - usageStartedAt, phase, exitCode, errorCode: error?.code || null, systemErrorCode, stdoutBytes: total, stderrBytes: stderrTotal });
        if (error) reject(error); else resolve(value);
      };
      const send = message => {
        if (!settled) child.stdin.write(JSON.stringify(message) + '\n');
      };
      const timer = setTimeout(() => finish(failure('USAGE_TIMEOUT', 'Codex не ответил вовремя. Проверьте соединение и повторите.')), Math.min(timeoutMs, 120000));
      const onAbort = () => { void finish(cancelled()); };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      const handleLine = line => {
        if (!line.trim() || settled) return;
        let message;
        try { message = JSON.parse(line); } catch { return void finish(failure('INVALID_USAGE', 'Codex вернул неподдерживаемый ответ.')); }
        if (!record(message)) return void finish(failure('INVALID_USAGE', 'Codex вернул неподдерживаемый ответ.'));
        if (message.id !== (phase === 'initialize' ? 0 : 1)) return;
        if (message.error) {
          const authError = /not logged|unauthori[sz]ed|authenticat|login required|sign.in|\b401\b/i.test(typeof message.error.message === 'string' ? message.error.message : '');
          return void finish(failure(authError ? 'AUTH_REQUIRED' : 'USAGE_FAILED', authError ? 'Войдите в Codex, затем обновите лимиты.' : 'Не удалось получить лимиты Codex. Повторите после проверки соединения.'));
        }
        if (!Object.hasOwn(message, 'result')) return void finish(failure('INVALID_USAGE', 'Codex вернул неподдерживаемый ответ.'));
        if (phase === 'initialize') {
          phase = 'usage';
          try { send({ method: 'initialized', params: {} }); send({ id: 1, method: 'account/rateLimits/read' }); }
          catch { void finish(failure('USAGE_FAILED', 'Соединение с Codex прервано.')); }
        } else {
          try { void finish(null, normalizeUsage(message.result, clock())); }
          catch (error) { void finish(error instanceof CodexError ? error : failure('INVALID_USAGE', 'Codex вернул неподдерживаемый ответ.')); }
        }
      };
      try {
        child = start(cliPath, ['app-server', '--listen', 'stdio://'], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: childEnvironment });
        child.stdin.on('error', () => finish(failure('USAGE_FAILED', 'Соединение с Codex прервано.')));
        child.stdout.on('data', chunk => {
          if (settled) return;
          total += chunk.length;
          if (total > MAX_OUTPUT) return void finish(failure('OUTPUT_LIMIT', 'Слишком большой служебный ответ Codex.'));
          pending += decoder.write(chunk);
          let position;
          while (!settled && (position = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, position);
            pending = pending.slice(position + 1);
            handleLine(line);
          }
        });
        child.stderr.on('data', chunk => {
          if (settled) return;
          stderrTotal += chunk.length;
          if (stderrTotal > MAX_OUTPUT) void finish(failure('OUTPUT_LIMIT', 'Слишком большой служебный ответ Codex.'));
        });
        child.once('error', error => {
          systemErrorCode = /^[A-Z0-9_]{1,40}$/.test(error.code || '') ? error.code : null;
          void finish(failure('CLI_START_FAILED', 'Не удалось запустить службу лимитов Codex.'));
        });
        child.once('close', code => {
          exitCode = Number.isInteger(code) ? code : null;
          void finish(failure('USAGE_FAILED', 'Служба лимитов Codex завершилась без ответа.'));
        });
        send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'codex_companion', title: 'Codex Companion', version: require('../package.json').version } } });
      } catch (error) {
        systemErrorCode = /^[A-Z0-9_]{1,40}$/.test(error.code || '') ? error.code : null;
        void finish(failure('CLI_START_FAILED', 'Не удалось запустить службу лимитов Codex.'));
      }
    });
  }

  // An OS deep link can start a fresh copy without the required proxy flags.
  // Pass only a boolean back to the app. Never log process command lines.
  async function runningWithProxy(desktopPath, proxyUrl) {
    if (!isPackageDesktop(desktopPath) || !proxyUrl) return false;
    const proxy = proxyEnvironment({}, proxyUrl).HTTP_PROXY;
    const input = Buffer.from(JSON.stringify({ desktopPath, proxy })).toString('base64');
    const check = await powershell('verify-desktop-proxy', `
      $expected = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
      $roots = @(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object {
        $_.ExecutablePath -eq $expected.desktopPath -and $_.CommandLine -notmatch ' --type='
      })
      if ($roots.Count -eq 1 -and ($roots[0].CommandLine.Replace('"','').Split(' ') -contains ('--proxy-server=' + $expected.proxy))) { 'yes' }
    `, 7000, undefined, input);
    return check.trim() === 'yes';
  }
  return { discoverCodex, launchCodex, readUsage, runningWithProxy, getDesktopAlias, verifyDesktop };
}

module.exports = { ...createBackend(), createBackend, proxyEnvironment, _test: { createBackend, normalizeUsage, proxyEnvironment, selectOwnedProcesses, processIdentityScript, processTargetsScript, encodeProcessTargets } };
