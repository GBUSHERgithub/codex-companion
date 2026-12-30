'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { TextDecoder } = require('node:util');
const { freshTotp, validateTotpConfig } = require('./totp.cjs');
const { validateCiscoAddress } = require('./cisco-store.cjs');

// The official CLI owns authentication. Only the matching user's Cisco UI may
// be closed to release its exclusive control; the VPN agent/service stays up.
// Secrets travel through stdin, never through argv, env or logs.
const ERRORS = Object.freeze({
  CISCO_UNSUPPORTED_PLATFORM: 'Автоматический вход Cisco доступен только в Windows.',
  CISCO_NOT_FOUND: 'Не найден vpncli.exe. Установите Cisco Secure Client или укажите путь к его CLI.',
  CISCO_INVALID_PATH: 'Укажите полный путь к штатному vpncli.exe Cisco.',
  CISCO_INVALID_PROFILE: 'Проверьте адрес, логин, пароль и TOTP Cisco.',
  CISCO_AUTH_FAILED: 'Cisco отклонил вход или повторно запросил данные. Проверьте настройки; повторной попытки не было.',
  CISCO_CERTIFICATE_REQUIRED: 'Cisco требует проверки сертификата. Откройте штатное приложение Cisco.',
  CISCO_INTERACTION_REQUIRED: 'Cisco требует ручного действия: браузер, подтверждение или другой способ входа. Откройте Cisco.',
  CISCO_UNSUPPORTED_PROMPT: 'Cisco запросил неподдерживаемое поле. Автоматический ввод остановлен; откройте Cisco.',
  CISCO_TIMEOUT: 'Cisco не подтвердил результат вовремя. Проверьте состояние в штатном приложении.',
  CISCO_POSTURE_UPLOAD: 'Cisco не подтвердил подключение. Не удалось отправить результаты проверки устройства (HostScan). Проверьте доступность VPN-шлюза или обратитесь к администратору.',
  CISCO_UI_NOT_FOUND: 'Окно Cisco Secure Client недоступно. Проверьте установку клиента Cisco.',
  CISCO_CANCELLED: 'Операция Cisco отменена. Текущее состояние VPN можно проверить в Cisco.',
  CISCO_PROCESS_FAILED: 'Не удалось выполнить штатную команду Cisco.',
  CISCO_OUTPUT_LIMIT: 'Cisco вернул слишком большой ответ. Автоматическая операция остановлена.',
  CISCO_STATE_UNKNOWN: 'Cisco не сообщил состояние VPN. Откройте штатное приложение Cisco.',
  CISCO_TOTP_FAILED: 'Не удалось сформировать одноразовый код Cisco. Проверьте TOTP и часы Windows.',
  CISCO_BUSY: 'Операция Cisco уже выполняется.',
});
const failure = code => Object.assign(new Error(ERRORS[code] || ERRORS.CISCO_PROCESS_FAILED), {
  code: Object.hasOwn(ERRORS, code) ? code : 'CISCO_PROCESS_FAILED',
});
const knownFailure = error => failure(Object.hasOwn(ERRORS, error?.code) ? error.code : 'CISCO_PROCESS_FAILED');
const noControls = value => typeof value === 'string' && !/[\x00-\x1f\x7f\u2028\u2029]/.test(value);

// Windows Cisco emits localized text in the ANSI code page. Keep incomplete
// UTF-8 bytes until the encoding is known, including byte-split prompts.
function outputDecoder() {
  let pending = Buffer.alloc(0), decoder, encoding = 'utf8';
  const decode = (chunk, ending = false) => {
    if (decoder) return ending ? decoder.end() : decoder.write(chunk);
    pending = Buffer.concat([pending, chunk]);
    if (!pending.some(byte => byte >= 128)) {
      const text = pending.toString('ascii'); pending = Buffer.alloc(0); return text;
    }
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(pending, { stream: !ending });
      if (!ending && !/[^\x00-\x7f]/.test(text)) return '';
      decoder = new StringDecoder('utf8');
    } catch {
      encoding = 'windows-1251';
      const ansi = new TextDecoder('windows-1251');
      decoder = { write: value => ansi.decode(value, { stream: true }), end: () => ansi.decode() };
    }
    const result = decoder.write(pending); pending = Buffer.alloc(0);
    return ending ? result + decoder.end() : result;
  };
  return { write: chunk => decode(chunk), end: () => decode(Buffer.alloc(0), true), get encoding() { return encoding; } };
}

function encodeInput(text, encoding) {
  if (encoding !== 'windows-1251') return text;
  const decoder = new TextDecoder('windows-1251'), mapping = new Map();
  for (let byte = 0; byte < 256; byte++) mapping.set(decoder.decode(Uint8Array.of(byte)), byte);
  return Buffer.from([...text].map(char => {
    if (!mapping.has(char)) throw failure('CISCO_INVALID_PROFILE');
    return mapping.get(char);
  }));
}

function releaseCiscoUi(cliPath, signal) {
  const root = path.win32.dirname(cliPath);
  const uiPaths = [path.win32.join(root, 'UI', 'csc_ui.exe'), path.win32.join(root, 'vpnui.exe')];
  const encodedPaths = Buffer.from(JSON.stringify(uiPaths), 'utf8').toString('base64');
  const script = `$ErrorActionPreference='Stop'; $ciscoUiPaths=([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPaths}')) | ConvertFrom-Json); $ciscoSession=(Get-Process -Id $PID).SessionId; Get-Process -Name csc_ui,vpnui -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ($ciscoUiPaths -contains $_.Path) -and $_.SessionId -eq $ciscoSession } | ForEach-Object { Stop-Process -InputObject $_ -ErrorAction Stop }; exit 0`;
  const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => execFile(powershell,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 10000, maxBuffer: 4096, signal },
    error => error ? reject(failure(signal?.aborted ? 'CISCO_CANCELLED' : 'CISCO_PROCESS_FAILED')) : resolve()));
}

async function openCiscoUi(cliPath) {
  const root = path.win32.dirname(cliPath);
  for (const candidate of [path.win32.join(root, 'UI', 'csc_ui.exe'), path.win32.join(root, 'vpnui.exe')]) {
    try { if (!(await fs.stat(candidate)).isFile()) continue; } catch { continue; }
    await new Promise((resolve, reject) => {
      const child = spawn(candidate, [], { shell: false, detached: true, windowsHide: false, stdio: 'ignore', cwd: path.win32.dirname(candidate) });
      child.once('error', reject); child.once('spawn', () => { child.unref(); resolve(); });
    });
    return true;
  }
  return false;
}

// Best-effort diagnostic only. Never send raw event messages to Electron:
// the posture log may contain server names or other private information.
function postureUploadFailed(since, signal) {
  if (!Number.isSafeInteger(since) || since < 0 || signal?.aborted) return Promise.resolve(false);
  const script = `
    $ErrorActionPreference='Stop'
    $start=[DateTimeOffset]::FromUnixTimeMilliseconds(${since}).LocalDateTime
    $filter=@{LogName='Cisco Secure Client - Secure Firewall Posture';ProviderName='csc_cscan';Id=259;StartTime=$start}
    try {
      foreach ($event in (Get-WinEvent -FilterHashtable $filter -MaxEvents 100)) {
        if ($event.Message -match 'failed to post scan') { [Console]::Write('UPLOAD_FAILED'); break }
      }
    } catch { }
  `;
  const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise(resolve => execFile(powershell,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide:true, timeout:5000, maxBuffer:4096, signal },
    (error, stdout) => resolve(!error && stdout.trim() === 'UPLOAD_FAILED')));
}

function validateProfile(value) {
  try {
    if (!value || !noControls(value.username) || !value.username.trim() || value.username.length > 256 ||
        !noControls(value.password) || !value.password || value.password.length > 8192 ||
        !noControls(value.group || '') || (value.group || '').length > 256) throw failure('CISCO_INVALID_PROFILE');
    return { server: validateCiscoAddress(value.server), username: value.username, password: value.password,
      group: value.group || '', cliPath: value.cliPath || '', totp: validateTotpConfig(value.totp) };
  } catch { throw failure('CISCO_INVALID_PROFILE'); }
}

function validateCliPath(value) {
  if (!noControls(value) || value.length > 1024 || !/^[a-z]:[\\/]/i.test(value) ||
      /["<>|?*]/.test(value) || value.slice(2).includes(':') || path.win32.basename(value).toLowerCase() !== 'vpncli.exe') {
    throw failure('CISCO_INVALID_PATH');
  }
  return path.win32.normalize(value);
}

const PROMPTS = [
  ['totp', 'Second Password|Второй пароль'],
  ['username', 'Username|User name|Имя пользователя|Логин'],
  ['password', 'Password|Пароль'],
  ['group', 'Group|Группа'],
].map(([kind, label]) => [kind, new RegExp(`^(?:>>\\s*)?(?:${label})(?:\\s*\\[[^\\]\\r\\n]{0,512}\\])?\\s*:\\s*(?:\\[[^\\]\\r\\n]{0,512}\\]\\s*)?`, 'iu')]);

function blockedOutput(text) {
  if (/untrusted|certificate[^\n]*(?:invalid|expired|untrusted|not trusted|verify|accept|validation fail)|(?:invalid|expired)[^\n]*certificate|сертификат[^\n]*(?:недовер|недейств|ист[её]к|принять|провер)/iu.test(text)) return 'CISCO_CERTIFICATE_REQUIRED';
  if (/authentication (?:failed|rejected)|login (?:failed|denied)|invalid credentials|incorrect password|неверн[^\n]*(?:парол|уч[её]тн)|ошибка аутентификации|вход отклон[её]н/iu.test(text)) return 'CISCO_AUTH_FAILED';
  if (/\b(?:saml|sso|sms|push|duo)\b|single sign.?on|(?:external|web) browser|browser[^\n]*(?:authenticat|login)|respond to banner|accept\s*\?|\[(?:y\/n|yes\/no)\]|press (?:any key|enter)|new password|confirm password|re.?enter[^\n]*password|password[^\n]*(?:expired|change)|новый пароль|подтверд[^\n]*парол|браузер|принять\s*\?|подтверд[^\n]*вход|нажмите (?:enter|ввод|любую клавишу)/iu.test(text)) return 'CISCO_INTERACTION_REQUIRED';
  if (/^\s*>>\s*(?:error|ошибка)\s*:/iu.test(text)) return 'CISCO_PROCESS_FAILED';
  return null;
}

function createCiscoBackend({ log = () => {}, spawnImpl = spawn, fs: io = fs,
  platform = process.platform, env = process.env, freshTotpImpl = freshTotp,
  prepareClientImpl = releaseCiscoUi, openClientImpl = openCiscoUi, shouldOpenClient = () => false,
  checkPostureImpl = postureUploadFailed, postureDelaysMs = [15000, 40000, 95000],
  statusTimeoutMs = 15000, connectTimeoutMs = 180000, disconnectTimeoutMs = 30000 } = {}) {
  let mutating = false;
  const writeLog = (stage, event, extra = {}) => {
    try { log({ component: 'cisco', stage, event, ...extra }); } catch {}
  };
  async function discover(cliPath) {
    if (platform !== 'win32') throw failure('CISCO_UNSUPPORTED_PLATFORM');
    const candidates = cliPath ? [validateCliPath(cliPath)] : [...new Set([
      env['ProgramFiles(x86)'], env.ProgramFiles, env.ProgramW6432,
      'C:\\Program Files (x86)', 'C:\\Program Files',
    ].filter(value => noControls(value) && /^[a-z]:[\\/]/i.test(value)).flatMap(root => [
      path.win32.join(root, 'Cisco', 'Cisco Secure Client', 'vpncli.exe'),
      path.win32.join(root, 'Cisco', 'Cisco AnyConnect Secure Mobility Client', 'vpncli.exe'),
    ]))];
    for (const candidate of candidates) {
      try { if ((await io.stat(candidate)).isFile()) return candidate; } catch {}
    }
    throw failure('CISCO_NOT_FOUND');
  }

  function run(mode, { cliPath = '', profile, signal, onStatus = () => {} } = {}) {
    const timeoutMs = mode === 'connect' ? connectTimeoutMs : mode === 'disconnect' ? disconnectTimeoutMs : statusTimeoutMs;
    const started = Date.now();
    return new Promise((resolve, reject) => {
      let child, settled = false, stage = 'checking', actualPath = '', sentCommand = mode !== 'status';
      let lastState = null, totalBytes = 0, statePending = false;
      const sent = new Set();
      const otpAbort = new AbortController();
      let postureTimer, uploadFailed = false;
      const buffers = { stdout: '', stderr: '' };
      const decoders = { stdout: outputDecoder(), stderr: outputDecoder() };
      const defaultSuffix = { stdout: false, stderr: false };
      const report = value => {
        stage = value;
        writeLog(value, 'started');
        try { onStatus(value); } catch {}
      };
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(postureTimer);
        signal?.removeEventListener('abort', abort);
        otpAbort.abort();
        const done = () => {
          writeLog(stage, error ? 'failed' : 'completed', { durationMs: Date.now() - started,
            ...(error ? { code: error.code } : {}) });
          if (error) reject(error); else resolve(value);
        };
        if (child && child.exitCode == null && !child.killed) {
          // Success has no pending auth field: exit cleanly to release Cisco's
          // exclusive client capability before another operation starts.
          if (!error && mode === 'connect') {
            let cleaned = false;
            const complete = () => { if (cleaned) return; cleaned = true; clearTimeout(cleanup); done(); };
            const cleanup = setTimeout(() => { try { child.kill(); } catch {} complete(); }, 1500);
            child.once('close', complete);
            try { child.stdin.end(encodeInput('exit\n', decoders.stdout.encoding)); } catch { try { child.kill(); } catch {} complete(); }
            return;
          }
          try { child.stdin?.destroy(); child.kill(); } catch {}
        }
        done();
      };
      const abort = () => finish(failure('CISCO_CANCELLED'));
      const timer = setTimeout(() => finish(failure(uploadFailed ? 'CISCO_POSTURE_UPLOAD' : 'CISCO_TIMEOUT')), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      const write = (value, onWritten) => {
        if (settled || signal?.aborted) return;
        if (!child?.stdin?.writable) return finish(failure('CISCO_PROCESS_FAILED'));
        try { child.stdin.write(encodeInput(`${value}\n`, decoders.stdout.encoding), error => {
          if (error) finish(failure('CISCO_PROCESS_FAILED'));
          else if (!settled && !signal?.aborted) onWritten?.();
        }); }
        catch { finish(failure('CISCO_PROCESS_FAILED')); }
      };
      // The CLI remains the sole authority for connection state. A failed
      // HostScan upload can still recover before the normal connect timeout.
      const checkPosture = index => {
        if (settled || index >= postureDelaysMs.length) return;
        postureTimer = setTimeout(async () => {
          let failed = false;
          try { failed = await checkPostureImpl(started, otpAbort.signal); } catch {}
          if (settled || signal?.aborted) return;
          if (failed === true) {
            uploadFailed = true;
            report('postureUploadFailed');
          } else checkPosture(index + 1);
        }, postureDelaysMs[index]);
      };
      const flushState = () => {
        if (settled || !statePending) return;
        statePending = false;
        const value = lastState;
        if (mode === 'connect' && value === 'connected') {
          report('connected'); finish(null, { status: 'connected', alreadyConnected: !sentCommand });
        }
      };
      const state = value => {
        lastState = value;
        if (statePending) return;
        statePending = true;
        // Consume the complete batch before acting on its last state. Startup
        // notifications can contain an older Disconnected followed by Connected.
        queueMicrotask(flushState);
      };
      const prompt = kind => {
        if (mode !== 'connect' || !sentCommand) { finish(failure('CISCO_UNSUPPORTED_PROMPT')); return; }
        if (sent.has(kind) || (kind === 'username' && sent.has('password')) ||
            (kind === 'group' && (sent.has('username') || sent.has('password')))) {
          finish(failure('CISCO_AUTH_FAILED')); return;
        }
        if ((kind === 'password' && !sent.has('username')) || (kind === 'totp' && !sent.has('password'))) {
          finish(failure('CISCO_UNSUPPORTED_PROMPT')); return;
        }
        sent.add(kind);
        report(kind);
        if (kind !== 'totp') { write(profile[kind]); return; }
        // Compute only when the second-password prompt arrives; an expiring
        // token may wait for the next period. Abort also cancels that wait.
        Promise.resolve().then(() => freshTotpImpl(profile.totp, { signal: otpAbort.signal })).then(code => {
          if (settled || signal?.aborted) return;
          if (typeof code !== 'string' || !/^\d{6,8}$/.test(code)) { finish(failure('CISCO_TOTP_FAILED')); return; }
          write(code, () => { report('waitingCisco'); checkPosture(0); });
        }, error => { if (!settled) finish(failure(error?.code === 'CISCO_CANCELLED' ? 'CISCO_CANCELLED' : 'CISCO_TOTP_FAILED')); });
      };
      const processRecord = text => {
        const errorCode = blockedOutput(text);
        if (errorCode) { finish(failure(errorCode)); return; }
        const match = /^(?:>>\s*)?(?:state|состояние)\s*:\s*(connected|disconnected|connecting|disconnecting|reconnecting|unknown|подключено|отключено|подключение|отключение|неизвестное)\s*$/iu.exec(text.trim());
        if (match) {
          const value = match[1].toLowerCase();
          state(({ подключено: 'connected', отключено: 'disconnected', подключение: 'connecting', отключение: 'disconnecting', неизвестное: 'unknown' })[value] || value);
          return;
        }
        if (/^(?:>>\s*)?(?:state|состояние)\s*:/iu.test(text)) return;
        // Other notices, version/copyright and group lists are informational.
        // A question or an input-shaped line is never answered speculatively.
        if (/\?\s*$|\[[^\]]*\]\s*$/.test(text) ||
            (!/^>>\s*(?:notice|warning|уведомление)\s*:/iu.test(text) && /:\s*$/.test(text))) {
          finish(failure('CISCO_UNSUPPORTED_PROMPT'));
        }
      };
      const drain = (channel, ending = false) => {
        while (!settled && buffers[channel]) {
          buffers[channel] = buffers[channel].replace(/^[\s\uFEFF]+/u, '');
          if (!buffers[channel]) return;
          if (defaultSuffix[channel]) {
            if (buffers[channel].startsWith('[')) {
              const end = buffers[channel].indexOf(']');
              if (end < 0) return;
              buffers[channel] = buffers[channel].slice(end + 1);
            }
            defaultSuffix[channel] = false;
            if (!buffers[channel].trim()) return;
          }
          const text = buffers[channel];
          const firstLine = text.split(/\r?\n/, 1)[0];
          const blocked = blockedOutput(firstLine);
          if (blocked) { finish(failure(blocked)); return; }
          const vpnPrompt = /^VPN\s*>\s*/iu.exec(text);
          if (vpnPrompt) { buffers[channel] = text.slice(vpnPrompt[0].length); continue; }
          const found = PROMPTS.map(([kind, pattern]) => [kind, pattern.exec(text)]).find(([, match]) => match);
          if (found) {
            buffers[channel] = text.slice(found[1][0].length);
            defaultSuffix[channel] = true;
            prompt(found[0]);
            continue;
          }
          const newline = text.indexOf('\n');
          if (newline >= 0) {
            buffers[channel] = text.slice(newline + 1);
            processRecord(text.slice(0, newline).replace(/\r$/, ''));
          } else if (ending) {
            buffers[channel] = '';
            processRecord(text);
          } else {
            // Partial notices (including "notice:") are not input prompts.
            if (/\?\s*$|\[[^\]]*\]\s*$/.test(text) ||
                (!/^(?:>>\s*(?:state|notice|warning|состояние|уведомление)\s*:|Cisco\b|Copyright\b)/iu.test(text) && /:\s*$/.test(text))) processRecord(text);
            return;
          }
        }
      };
      const consume = (channel, chunk) => {
        if (settled) return;
        totalBytes += Buffer.byteLength(chunk);
        if (totalBytes > 128 * 1024) { finish(failure('CISCO_OUTPUT_LIMIT')); return; }
        buffers[channel] += decoders[channel].write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        buffers[channel] = buffers[channel].replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
        drain(channel);
        if (buffers[channel].length > 8192) finish(failure('CISCO_OUTPUT_LIMIT'));
      };
      report('checking');
      discover(cliPath).then(async found => {
        if (settled || signal?.aborted) return;
        actualPath = found;
        if (mode !== 'status') {
          try { await prepareClientImpl(actualPath, otpAbort.signal); }
          catch (error) { finish(knownFailure(error)); return; }
          if (settled || signal?.aborted) return;
        }
        try {
          const args = mode === 'status' ? ['state'] : mode === 'connect' ? ['-s', 'connect', profile.server] : ['disconnect'];
          if (mode !== 'status') report(mode === 'connect' ? 'connecting' : 'disconnecting');
          child = spawnImpl(actualPath, args, { shell: false, windowsHide: true,
            cwd: path.win32.dirname(actualPath), env: { ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
          child.on('error', () => finish(failure('CISCO_PROCESS_FAILED')));
          child.stdin.on('error', () => finish(failure('CISCO_PROCESS_FAILED')));
          child.stdout.on('data', chunk => consume('stdout', chunk));
          child.stderr.on('data', chunk => consume('stderr', chunk));
          child.stdout.on('error', () => finish(failure('CISCO_PROCESS_FAILED')));
          child.stderr.on('error', () => finish(failure('CISCO_PROCESS_FAILED')));
          child.once('close', () => {
            if (settled) return;
            for (const channel of ['stdout', 'stderr']) { buffers[channel] += decoders[channel].end(); drain(channel, true); }
            flushState();
            if (!settled && mode === 'status' && ['connected', 'disconnected'].includes(lastState)) {
              report(lastState); finish(null, { status: lastState, cliPath: actualPath });
            } else if (!settled && mode === 'disconnect' && lastState === 'disconnected') {
              report('disconnected'); finish(null, { status: 'disconnected' });
            }
            if (!settled) finish(failure(mode === 'status' || !lastState ? 'CISCO_STATE_UNKNOWN' : 'CISCO_PROCESS_FAILED'));
          });
        } catch { finish(failure('CISCO_PROCESS_FAILED')); }
      }, error => finish(knownFailure(error)));
    });
  }

  async function mutate(mode, options) {
    if (mutating) throw failure('CISCO_BUSY');
    mutating = true;
    try {
      const current = await run('status', { cliPath: options.cliPath, signal: options.signal, onStatus: options.onStatus });
      const chosen = mode === 'toggle' ? (current.status === 'connected' ? 'disconnect' : 'connect') : mode;
      let result;
      if (chosen === 'connect' && current.status === 'connected') result = { status: 'connected', alreadyConnected: true };
      else if (chosen === 'disconnect' && current.status === 'disconnected') result = { status: 'disconnected' };
      else {
        const checked = chosen === 'connect' ? validateProfile(options.profile) : undefined;
        result = await run(chosen, { ...options, profile: checked, cliPath: current.cliPath });
      }
      if (!options.signal?.aborted && shouldOpenClient()) {
        try { const opened = await openClientImpl(current.cliPath); writeLog('client-ui', opened === false ? 'not-found' : 'opened'); }
        catch { writeLog('client-ui', 'failed'); }
      }
      return result;
    } finally { mutating = false; }
  }
  return {
    openClient: async ({ cliPath = '' } = {}) => {
      if (mutating) throw failure('CISCO_BUSY');
      const executable = await discover(cliPath);
      if (mutating) throw failure('CISCO_BUSY');
      try {
        if (await openClientImpl(executable) === false) throw failure('CISCO_UI_NOT_FOUND');
      } catch { throw failure('CISCO_UI_NOT_FOUND'); }
      writeLog('client-ui', 'opened');
    },
    status: (options = {}) => run('status', options),
    connect: ({ profile, signal, onStatus } = {}) => {
      let checked;
      try { checked = validateProfile(profile); } catch (error) { return Promise.reject(error); }
      return mutate('connect', { profile: checked, cliPath: checked.cliPath, signal, onStatus });
    },
    disconnect: (options = {}) => mutate('disconnect', options),
    toggle: (options = {}) => mutate('toggle', { ...options, cliPath: options.cliPath || options.profile?.cliPath || '' }),
  };
}

module.exports = { createCiscoBackend };
