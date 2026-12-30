'use strict';

const fs = require('node:fs/promises');
const path = require('node:path').win32;
const cp = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');

// IDs are stable across upgrades. File paths and icons are local facts, never
// instructions from a shared profile. No command, URI, or arguments in an entry.
const names = Object.freeze({
  codex:'Codex', chatgpt:'ChatGPT', copilot:'Microsoft Copilot', vscode:'VS Code',
  discord:'Discord', chrome:'Google Chrome', edge:'Microsoft Edge', firefox:'Firefox',
  telegram:'Telegram', slack:'Slack', zoom:'Zoom', spotify:'Spotify', notepad:'Блокнот'
});
const aliases = {
  codex:['OpenAI.Codex_2p2nqsd0c76g0','chatgpt-desktop.exe'],
  chatgpt:['OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0','ChatGPT.exe'],
  notepad:['Microsoft.WindowsNotepad_8wekyb3d8bbwe','notepad.exe']
};
const custom = /^custom-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const invalid = 'Выбери локальную программу с расширением .exe.';
const missing = 'Программа перемещена или недоступна. Найди её заново.';
const failed = 'Windows не смогла открыть программу. Проверь права на запуск.';
const statusError = 'Не удалось проверить, какие программы открыты.';
const lower = s => s.toLowerCase();

function localExe(file) {
  if (typeof file !== 'string' || file.length > 2048 || !/^[a-z]:\\/i.test(file) ||
      !/\.exe$/i.test(file) || file !== path.normalize(file)) return false;
  return file.slice(3).split('\\').every(part => part && !/[. ]$/.test(part) &&
    !/[<>:"/|?*\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) && !/\.asar$/i.test(part));
}
const onDrive = (file, drives) => localExe(file) && drives.includes(lower(file.slice(0,2)));

// Use the active user's registered desktop aliases for packaged applications.
// Running the binary in WindowsApps directly can start it without its identity.
const driveList = String.raw`
$drives=@([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -in 'Fixed','Removable' } | ForEach-Object { $_.Name.Substring(0,2) })
`;
const drivesOnly = driveList + 'ConvertTo-Json -InputObject @{drives=$drives} -Compress';
const inventory = driveList + String.raw`
$packages=@{}
function Resolve-Package($id,$name,$family,$aliasName) {
  try {
    $p=Get-AppxPackage -Name $name | Where-Object { $_.PackageFamilyName -eq $family -and $_.Status -eq 'Ok' } |
      Sort-Object Version -Descending | Select-Object -First 1
    if (!$p) {return}
    $manifest=Get-AppxPackageManifest -Package $p.PackageFullName
    foreach ($a in $manifest.Package.Applications.Application) {
      $names=@($a.Extensions.Extension | Where-Object { $_.Category -eq 'windows.appExecutionAlias' } |
        ForEach-Object { $_.AppExecutionAlias.ExecutionAlias.Alias })
      if ($names -notcontains $aliasName) {continue}
      $exe=Join-Path $p.InstallLocation $a.Executable.Replace('/','\')
      $aliasFile=Join-Path $env:LOCALAPPDATA "Microsoft\WindowsApps\$family\$aliasName"
      $item=Get-Item -LiteralPath $aliasFile -Force
      if (!$item.PSIsContainer -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        $packages[$id]=$exe
      }
      return
    }
  } catch {}
}
Resolve-Package codex OpenAI.Codex OpenAI.Codex_2p2nqsd0c76g0 chatgpt-desktop.exe
Resolve-Package chatgpt OpenAI.ChatGPT-Desktop OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0 ChatGPT.exe
Resolve-Package notepad Microsoft.WindowsNotepad Microsoft.WindowsNotepad_8wekyb3d8bbwe notepad.exe
ConvertTo-Json -InputObject @{drives=$drives;packages=$packages} -Compress
`;
// Only indices are returned. No window titles, arguments or unrelated paths.
const live = String.raw`
$wanted=ConvertFrom-Json -InputObject $env:COMPANION_DEMO_FILES
$session=[Diagnostics.Process]::GetCurrentProcess().SessionId
$open=@{}
Get-CimInstance Win32_Process -Filter "SessionId=$session" -Property ExecutablePath |
  ForEach-Object { if ($_.ExecutablePath) {$open[$_.ExecutablePath]=$true} }
$matchesFound=@(for ($i=0; $i -lt $wanted.files.Count; $i++) {
  if ($open.ContainsKey($wanted.files[$i])) {$i}
})
ConvertTo-Json -InputObject $matchesFound -Compress
`;

function environment(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) =>
    !/^(?:ELECTRON_|COMPANION_|CODEX_|BREAKPAD_|CHROME_CRASHPAD_|CRASHPAD_|NODE_OPTIONS$|NODE_PATH$|(?:HTTP|HTTPS|ALL|NO|SOCKS)_PROXY$)/i.test(k)));
}

function createCatalog({ app, dialog, io = fs, env = process.env, execute = promisify(cp.execFile), spawn = cp.spawn }) {
  const system = env.SystemRoot || 'C:\\Windows';
  const local = env.LOCALAPPDATA;
  const roaming = env.APPDATA;
  const base = [env.ProgramW6432,env.ProgramFiles,env['ProgramFiles(x86)'],local && path.join(local,'Programs')];
  const roots = [...new Set(base.filter(Boolean))];
  const program = (...parts) => roots.map(root => path.join(root,...parts));
  const under = (root,...parts) => root ? path.join(root,...parts) : null;
  const powershell = path.join(system,'System32','WindowsPowerShell','v1.0','powershell.exe');

  async function read(script, extra={}) {
    const header = "$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n";
    const encoded = Buffer.from(header+script,'utf16le').toString('base64');
    const childEnv = {...environment(env),...extra};
    delete childEnv.PSModulePath;
    const {stdout} = await execute(powershell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encoded],
      {windowsHide:true,env:childEnv,timeout:6500,maxBuffer:65536});
    return JSON.parse(stdout.trim());
  }

  async function listSystem(includePackages) {
    try {
      const result = await read(includePackages ? inventory : drivesOnly);
      const drives = result.drives.filter(x => /^[a-z]:$/i.test(x)).map(lower);
      if (drives.length) return {drives, packages:result.packages || {}};
    } catch { /* A restricted PowerShell must not prevent local file selection. */ }
    return {drives:[lower(system.slice(0,2))],packages:{}};
  }

  async function regular(file, drives) {
    if (!onDrive(file,drives)) return false;
    try {
      const st = await io.lstat(file);
      if (!st.isFile() || st.isSymbolicLink() || !st.size) return false;
      const real = await io.realpath(file);
      return onDrive(real,drives) && lower(real) === lower(file);
    } catch { return false; }
  }

  async function versions(folder, executable, drives) {
    const root = under(local,folder);
    if (!root || !onDrive(path.join(root,executable),drives)) return [];
    try {
      return (await io.readdir(root,{withFileTypes:true}))
        .filter(d => d.isDirectory() && /^app-\d+(?:\.\d+){1,4}$/i.test(d.name))
        .map(d => d.name).sort((a,b) => b.localeCompare(a,'en',{numeric:true})).slice(0,5)
        .map(dir => path.join(root,dir,executable));
    } catch { return []; }
  }

  async function files(includePackages=true) {
    const {drives,packages} = await listSystem(includePackages);
    const [discord,slack] = await Promise.all([versions('Discord','Discord.exe',drives),versions('slack','slack.exe',drives)]);
    const options = {
      codex:[packages.codex,...program('Codex','Codex.exe'),...program('Codex','ChatGPT.exe')],
      chatgpt:[packages.chatgpt,...program('ChatGPT','ChatGPT.exe')],
      copilot:program('Microsoft','Copilot','Application','copilotapp.exe'),
      vscode:program('Microsoft VS Code','Code.exe'),
      discord:[...discord,...program('Discord','Discord.exe')],
      chrome:[...program('Google','Chrome','Application','chrome.exe'),under(local,'Google','Chrome','Application','chrome.exe')],
      edge:[...program('Microsoft','Edge','Application','msedge.exe'),under(local,'Microsoft','Edge','Application','msedge.exe')],
      firefox:program('Mozilla Firefox','firefox.exe'),
      telegram:[under(roaming,'Telegram Desktop','Telegram.exe'),...program('Telegram Desktop','Telegram.exe')],
      slack:[...slack,under(local,'slack','slack.exe'),...program('Slack','slack.exe')],
      zoom:[under(roaming,'Zoom','bin','Zoom.exe'),...program('Zoom','bin','Zoom.exe')],
      spotify:[under(roaming,'Spotify','Spotify.exe'),...program('Spotify','Spotify.exe')],
      notepad:[packages.notepad,under(system,'System32','notepad.exe')]
    };
    return {drives,packages,options};
  }

  async function describe(id,name,file) {
    let icon = '';
    try {
      const image = await app.getFileIcon(file,{size:'large'});
      const bytes = image.toPNG();
      if (bytes.length && bytes.length <= 65536) icon = 'data:image/png;base64,'+bytes.toString('base64');
    } catch { /* The renderer also supports an initials fallback. */ }
    return {id,name,path:file,icon};
  }

  async function discover() {
    const {drives,options} = await files();
    const entries = await Promise.all(Object.entries(options).map(async ([id,list]) => {
      for (const file of list) if (await regular(file,drives)) return describe(id,names[id],file);
      return null;
    }));
    return entries.filter(Boolean);
  }

  async function choose(win) {
    let selection;
    try {
      selection = await dialog.showOpenDialog(win,{
        title:'Выбери программу', buttonLabel:'Добавить',
        properties:['openFile','noResolveAliases','dontAddToRecent'],
        filters:[{name:'Приложения Windows',extensions:['exe']}]
      });
    } catch { throw new Error('Не удалось открыть окно выбора программы.'); }
    if (selection.canceled || !selection.filePaths?.length) return null;
    const [file] = selection.filePaths;
    if (selection.filePaths.length !== 1 || !localExe(file)) throw new Error(invalid);
    const {drives} = await listSystem();
    if (!await regular(file,drives)) throw new Error(invalid);
    const stem = path.parse(file).name.replace(/@/g,' ').replace(/[a-z0-9+_-]{48,}/ig,' ').trim();
    const name = [...stem].slice(0,64).join('') || 'Программа';
    return describe('custom-'+randomUUID(),name,file);
  }

  async function launch(entry) {
    const {id,path:file} = entry || {};
    if (!localExe(file) || typeof id !== 'string' || (!custom.test(id) && !Object.hasOwn(names,id)))
      throw new Error(invalid);
    const {drives,packages,options} = custom.test(id) ? await listSystem(false) : await files(Object.hasOwn(aliases,id));
    if (!await regular(file,drives)) throw new Error(missing);
    if (!custom.test(id) && !options[id].some(candidate => candidate && lower(candidate) === lower(file)))
      throw new Error(missing);
    let executable = file;
    if (Object.hasOwn(aliases,id) && packages[id] && lower(packages[id]) === lower(file)) {
      executable = under(local,'Microsoft','WindowsApps',...aliases[id]);
      if (!onDrive(executable,drives)) throw new Error(missing);
    }
    return new Promise((resolve,reject) => {
      try {
        const child = spawn(executable,[],{shell:false,detached:true,stdio:'ignore',
          cwd:path.dirname(file),env:environment(env)});
        child.once('error',() => reject(new Error(failed)));
        child.once('spawn',() => {child.unref();resolve(true);});
      } catch { reject(new Error(failed)); }
    });
  }

  async function running(entries) {
    const list = entries.filter(e => typeof e?.id === 'string' && localExe(e.path));
    if (!list.length) return [];
    const result = new Set();
    try {
      let start = 0;
      while (start < list.length) {
        const batch = [];
        let length = 0;
        while (start < list.length && length < 16000) {
          const item = list[start++];
          batch.push(item);
          length += JSON.stringify(item.path).length + 1;
        }
        const raw = JSON.stringify({files:batch.map(e => e.path)});
        const indices = await read(live,{COMPANION_DEMO_FILES:raw});
        if (!Array.isArray(indices)) throw new Error();
        for (const i of indices) {
          if (!Number.isInteger(i) || !batch[i]) throw new Error();
          result.add(batch[i].id);
        }
      }
    } catch { throw new Error(statusError); }
    return [...result];
  }

  return {discover,choose,launch,running};
}

module.exports = {createCatalog};
