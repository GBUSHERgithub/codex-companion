'use strict';
const path = require('node:path');
const { spawn: spawnChild } = require('node:child_process');

const program = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32',
  'WindowsPowerShell', 'v1.0', 'powershell.exe');
const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', '-'];
const failed = () => new Error('Не удалось проверить или изменить правила прокси Windows.');
const failedWatch = () => new Error('Не удалось запустить защиту настроек прокси Windows.');

// A static ASCII script goes to stdin. No URL, token, or script text is put on
// the command line. The data is not expanded as PowerShell source.
const script = String.raw`& {
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$request = ConvertFrom-Json -InputObject $env:COMPANION_PAC_REQUEST
$env:COMPANION_PAC_REQUEST = $null
# BEGIN WINDOWS BACKEND
function Test-Managed {
  foreach ($root in [Microsoft.Win32.Registry]::CurrentUser, [Microsoft.Win32.Registry]::LocalMachine) {
    $policy = $root.OpenSubKey('Software\Policies\Microsoft\Internet Explorer\Control Panel')
    if ($policy) {
      try {
        foreach ($flag in 'Proxy','AutoConfig','ConnectionsTab') {
          if ([int]$policy.GetValue($flag,0) -ne 0) { return $true }
        }
      } finally { $policy.Dispose() }
    }
    $policy = $root.OpenSubKey('Software\Policies\Microsoft\Windows\CurrentVersion\Internet Settings')
    if ($policy) {
      try {
        if ([int]$policy.GetValue('ProxySettingsPerUser',1) -eq 0) { return $true }
        foreach ($flag in 'AutoConfigURL','ProxyEnable','ProxyServer') {
          if ($policy.GetValueNames() -contains $flag) { return $true }
        }
      } finally { $policy.Dispose() }
    }
  }
  return $false
}
$registryPath = 'Software\Microsoft\Windows\CurrentVersion\Internet Settings'
function Get-PacState {
  $managed = Test-Managed
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($registryPath)
  if (!$key) { throw 'missing settings' }
  try {
    $exists = $key.GetValueNames() -contains 'AutoConfigURL'
    $manual = [int]$key.GetValue('ProxyEnable',0) -ne 0
    if ($exists -and $key.GetValueKind('AutoConfigURL') -ne [Microsoft.Win32.RegistryValueKind]::String) { $managed = $true }
    $url = [string]$key.GetValue('AutoConfigURL','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $result = @{ url = $url; exists = $exists; manual = $manual; managed = $managed }
    if (!$url -and $request.kind -eq 'read') {
      $result.direct = $false
      if (!$manual -and !$managed) {
        try {
          Initialize-Notify
          $result.direct = [Companion.WinInet]::IsDirect()
        } catch { $result.direct = $false }
      }
    }
    return $result
  } finally { $key.Dispose() }
}
function Initialize-Notify {
  Add-Type -Namespace Companion -Name WinInet -MemberDefinition '
    [StructLayout(LayoutKind.Sequential)]
    struct Config { public int autoDetect; public IntPtr url, proxy, bypass; }
    [StructLayout(LayoutKind.Sequential)]
    struct Options { public int size; public IntPtr connection; public int count, error; public IntPtr data; }
    [StructLayout(LayoutKind.Sequential)]
    struct Option { public int id; public IntPtr value; }
    [DllImport("winhttp.dll")] static extern bool WinHttpGetIEProxyConfigForCurrentUser(out Config config);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr data);
    [DllImport("wininet.dll",ExactSpelling=true)] public static extern bool InternetSetOptionW(IntPtr handle,int option,IntPtr data,int length);
    [DllImport("wininet.dll",ExactSpelling=true)] static extern bool InternetSetOptionW(IntPtr handle,int option,ref Options data,int length);
    [DllImport("wininet.dll",ExactSpelling=true)] static extern bool InternetQueryOptionW(IntPtr handle,int option,ref Options data,ref int length);
    public static string EffectiveUrl(bool direct) {
      Config c;
      if (!WinHttpGetIEProxyConfigForCurrentUser(out c)) throw new InvalidOperationException();
      try {
        if (direct && (c.autoDetect != 0 || !String.IsNullOrEmpty(Marshal.PtrToStringUni(c.proxy)))) return null;
        return Marshal.PtrToStringUni(c.url) ?? String.Empty;
      }
      finally {
        if (c.url != IntPtr.Zero) GlobalFree(c.url);
        if (c.proxy != IntPtr.Zero) GlobalFree(c.proxy);
        if (c.bypass != IntPtr.Zero) GlobalFree(c.bypass);
      }
    }
    const int Direct=1, AutoUrl=4, FlagsOption=1, UiFlagsOption=10;
    static Options List(int count) {
      if (IntPtr.Size != 8 || Marshal.SizeOf(typeof(Option)) != 16 || Marshal.SizeOf(typeof(Options)) != 32)
        throw new InvalidOperationException();
      return new Options { size=Marshal.SizeOf(typeof(Options)), count=count };
    }
    public static int Flags() {
      // Read UI flags so a temporarily unsuccessful WPAD lookup still counts as enabled.
      var list=List(1);
      int size=list.size;
      list.data=Marshal.AllocHGlobal(16);
      try {
        Marshal.StructureToPtr(new Option { id=UiFlagsOption },list.data,false);
        if (!InternetQueryOptionW(IntPtr.Zero,75,ref list,ref size)) throw new InvalidOperationException();
        return Marshal.ReadInt32(list.data,8);
      } finally { Marshal.FreeHGlobal(list.data); }
    }
    public static bool IsDirect() { return Flags()==Direct && EffectiveUrl(true)==String.Empty; }
    // Existing PACs change only the LAN URL. A temporary PAC on a direct LAN
    // adds the automatic URL bit in the same operation. On release remove
    // only our bit, keeping any new manual or autodetect choices intact.
    public static bool SetUrl(string url,bool fromDirect) {
      int flags=-1;
      if (fromDirect) {
        if (!IsDirect()) return false;
        flags=Direct|AutoUrl;
      } else if (url.Length==0) {
        int current=Flags();
        if ((current & AutoUrl)!=0) flags=current & ~AutoUrl;
      }
      var list=List(flags<0 ? 1 : 2);
      var entry = new Option { id=4, value=Marshal.StringToHGlobalUni(url) };
      try {
        list.data = Marshal.AllocHGlobal(16*list.count);
        Marshal.StructureToPtr(entry, list.data, false);
        if (flags>=0) Marshal.StructureToPtr(new Option { id=FlagsOption, value=(IntPtr)flags },
          IntPtr.Add(list.data,16),false);
        return InternetSetOptionW(IntPtr.Zero, 75, ref list, list.size);
      } finally {
        Marshal.FreeHGlobal(entry.value);
        if (list.data != IntPtr.Zero) Marshal.FreeHGlobal(list.data);
      }
    }'
}
function Publish-Change {
  foreach ($option in 39,37) { [void][Companion.WinInet]::InternetSetOptionW([IntPtr]::Zero,$option,[IntPtr]::Zero,0) }
  if ($request.apply) {
    for ($attempt=0; $attempt -lt 5; $attempt++) {
      if ([string]::Equals([Companion.WinInet]::EffectiveUrl($false),$request.next,[StringComparison]::Ordinal)) { return }
      Start-Sleep -Milliseconds 120
    }
    throw 'effective PAC mismatch'
  }
}
function Set-PacValue {
  if ($request.apply -and ![string]::Equals([Companion.WinInet]::EffectiveUrl($false),$request.expected,[StringComparison]::Ordinal)) {
    throw 'different effective automatic settings'
  }
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($registryPath,$true)
  if (!$key) { throw 'missing settings' }
  try {
    if ($request.apply -and [int]$key.GetValue('ProxyEnable',0) -ne 0) { return $false }
    $url = [string]$key.GetValue('AutoConfigURL','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if (![string]::Equals($url, $request.expected, [StringComparison]::Ordinal)) { return $false }
    if (![Companion.WinInet]::SetUrl([string]$request.next,($request.expected -eq ''))) { throw 'automatic configuration update failed' }
    # WinINet may normalize an empty REG_SZ to a missing value or the reverse.
    # Do not touch a new URL if the setting changed during the native call.
    if ($request.next -eq '') {
      $after = $key.GetValue('AutoConfigURL',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      if ($null -eq $after -and $request.exists) { $key.SetValue('AutoConfigURL','',[Microsoft.Win32.RegistryValueKind]::String) }
      elseif ($null -ne $after -and $after -ceq '' -and !$request.exists) { $key.DeleteValue('AutoConfigURL',$false) }
    }
    return $true
  } finally { $key.Dispose() }
}
# END WINDOWS BACKEND
function Replace-IfCurrent {
  if ($watch -and $observerProcess.HasExited) { return $false }
  if ($request.apply -and $owner.HasExited) { return $false }
  $state = Get-PacState
  if (![string]::Equals($state.url, $request.expected, [StringComparison]::Ordinal)) { return $false }
  if ($null -ne $request.expectedExists -and $state.exists -ne $request.expectedExists) { return $false }
  if ($request.apply -and ($state.manual -or $state.managed)) { return $false }
  if ($request.next -eq '' -and $state.managed) { return $false }
  return Set-PacValue
}
function Send-Result($value) {
  $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $value -Compress))
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes,0,$bytes.Length)
  $stream.Flush()
}
try {
  if ($request.kind -eq 'read') { Send-Result (Get-PacState); return }
  $watch = $request.kind -eq 'watch'
  $owner = [Diagnostics.Process]::GetProcessById([int]$request.owner)
  $null = $owner.Handle
  Initialize-Notify
  if ($watch) {
    $observerProcess = [Diagnostics.Process]::GetProcessById([int]$env:COMPANION_PAC_OBSERVER)
    $null = $observerProcess.Handle
    if ($owner.HasExited -or $observerProcess.HasExited) { throw 'owner gone' }
    [Console]::Out.WriteLine('READY')
    [Console]::Out.Flush()
    # An intentional stop terminates the observer host. Some parent jobs on
    # Windows allow a child to survive it, so also check its pinned handle.
    while (!$owner.WaitForExit(750)) {
      if ($observerProcess.HasExited) { return }
    }
  }
  # Serialize a pending apply and the watchdog if the parent dies mid-write.
  $mutex = [Threading.Mutex]::new($false,'Local\CodexCompanionPacMutation')
  $held = $false
  try {
    try { $held = $mutex.WaitOne(8000) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'busy' }
    $changed = Replace-IfCurrent
  } finally {
    if ($held) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
  }
  if ($changed) { Publish-Change }
  if (!$watch) { Send-Result $changed }
} catch { exit 1 }
}

`;

function validate(value) {
  if (typeof value !== 'string' || value.length > 8192 || /[\x00-\x1f\x7f]/.test(value)) throw failed();
  return value;
}
function isLocal(url) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/[^\s#\\]+$/.exec(url);
  return !!match && Number(match[1]) <= 65535;
}
function mutation(kind, expected, next, exists) {
  const apply = isLocal(validate(next));
  const currentLocal = isLocal(validate(expected));
  if (typeof exists !== 'boolean' || (!exists && next !== '') ||
      (!apply && !currentLocal) || (kind === 'watch' && (apply || !currentLocal))) throw failed();
  return { kind, owner: process.pid, expected, next, exists, apply };
}
function options(request) {
  const env = { ...process.env, COMPANION_PAC_REQUEST: JSON.stringify(request) };
  // Do not import modules from the parent's PowerShell version.
  for (const k of Object.keys(env)) if (/^(psmodulepath|node_options|node_path|electron_run_as_node)$/i.test(k)) delete env[k];
  if (request.kind === 'watch') env.ELECTRON_RUN_AS_NODE = '1';
  return { env, windowsHide: true, stdio: ['pipe','pipe','ignore'], detached: request.kind === 'watch' };
}

// Windows PowerShell 5.1 may exit before reading stdin in a detached process.
// Give it a hidden non-detached host outside the UI's Windows job. This runs
// only the current runtime, never a Node executable resolved through PATH.
function observerHost(executable, argumentsList, source) {
  const { spawn } = require('node:child_process');
  delete process.env.ELECTRON_RUN_AS_NODE;
  process.env.COMPANION_PAC_OBSERVER = String(process.pid);
  const worker = spawn(executable, argumentsList, { windowsHide:true, stdio:['pipe','inherit','ignore'] });
  delete process.env.COMPANION_PAC_REQUEST;
  worker.on('error', () => { process.exitCode = 1; });
  worker.stdin.on('error', () => { process.exitCode = 1; });
  worker.once('exit', code => { if (code !== 0) process.exitCode = 1; });
  worker.stdin.end(source, 'ascii');
}
const observer = '(' + observerHost.toString() + ')(...' + JSON.stringify([program, args, script]) + ');';

// Only the ready observer is detached from the event loop. stop() never touches
// a process found by PID. It closes only the child created by this invocation.
function invoke(spawn, request, timeout) {
  const watch = request.kind === 'watch';
  return new Promise((resolve, reject) => {
    const child = watch
      ? spawn(process.execPath, ['--input-type=commonjs', '-'], options(request))
      : spawn(program, args.slice(), options(request));
    let output = '', ready = false, stopped = false, exited = false;
    const listeners = new Set();
    const timer = setTimeout(abort, timeout);
    function stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      listeners.clear();
      if (!exited && !child.killed) { try { child.kill(); } catch {} }
    }
    function abort() {
      if (stopped || ready) return;
      stop();
      reject(watch ? failedWatch() : failed());
    }
    function onExit(callback) {
      if (stopped) return () => {};
      listeners.add(callback);
      if (exited) queueMicrotask(() => notify(callback));
      return () => listeners.delete(callback);
    }
    function notify(callback) {
      if (listeners.delete(callback)) Promise.resolve().then(() => { if (!stopped) return callback(); }).catch(() => {});
    }
    child.once('exit', () => {
      exited = true;
      if (ready) for (const callback of listeners) notify(callback);
    });
    child.on('error', abort);
    child.stdin.on('error', abort);
    child.stdout.on('error', abort);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (ready || stopped) return;
      output += chunk;
      if (output.length > 65536) return abort();
      if (!watch || !output.includes('\n')) return;
      if (output.trim() !== 'READY' || exited) return abort();
      clearTimeout(timer);
      ready = true;
      child.unref();
      child.stdin.unref?.();
      child.stdout.unref?.();
      resolve({ stop, onExit });
    });
    child.once('close', code => {
      exited = true;
      if (ready || stopped) return;
      clearTimeout(timer);
      if (watch || code !== 0) return abort();
      resolve({ stdout: output });
    });
    child.stdin.end(watch ? observer : script, 'utf8');
  });
}

class WindowsPac {
  constructor({ run, spawn = spawnChild, timeout = 12000 } = {}) {
    this.spawn = spawn; this.run = run; this.timeout = timeout;
  }
  async query(request) {
    try {
      const result = this.run
        ? await this.run(program, args.slice(), { ...options(request), input: script, timeout: this.timeout })
        : await invoke(this.spawn, request, this.timeout);
      return JSON.parse(result.stdout);
    } catch { throw failed(); }
  }
  async read() {
    const state = await this.query({ kind: 'read' });
    if (!state || typeof state.exists !== 'boolean' || typeof state.manual !== 'boolean' ||
        typeof state.managed !== 'boolean' || (!state.exists && state.url !== '')) throw failed();
    const result = { url: validate(state.url), exists: state.exists, manual: state.manual, managed: state.managed };
    if (!result.url && state.direct !== undefined) result.direct = !state.manual && !state.managed && state.direct === true;
    return result;
  }
  async replace(expectedUrl, nextUrl, exists = true, expectedExists) {
    const request = mutation('replace', expectedUrl, nextUrl, exists);
    if (expectedExists !== undefined) {
      if (typeof expectedExists !== 'boolean') throw failed();
      request.expectedExists = expectedExists;
    }
    const ok = await this.query(request);
    if (typeof ok !== 'boolean') throw failed();
    return ok;
  }
  async watch(expectedUrl, previousUrl, exists = true) {
    try { return await invoke(this.spawn, mutation('watch', expectedUrl, previousUrl, exists), this.timeout); }
    catch { throw failedWatch(); }
  }
}
module.exports = { WindowsPac };
