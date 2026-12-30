'use strict';
const {app,BrowserWindow,ipcMain,Tray,Menu,dialog,nativeImage,shell,clipboard,screen,session}=require('electron');
const fs=require('node:fs'),path=require('node:path');
const {createCatalog}=require('./catalog.cjs');
const {action,check,applyProfile,log,fresh,defaults,routeForApp}=require('./model.cjs');
const {normalizeSite,parseProfile,serializeProfile,routeFor}=require('./profile.cjs');
const home=path.join(app.getPath('appData'),'Companion Demo');
app.setName('Companion Demo');
fs.mkdirSync(home,{recursive:true});
app.setPath('userData',home);app.setPath('sessionData',home);
app.setAppUserModelId('studio.companion.demo');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
if(!app.requestSingleInstanceLock()){app.quit()}else{start()}
function start(){
const file=path.join(home,'demo-v1.json'),ico=path.join(__dirname,'../assets/icon.ico');
const catalog=createCatalog({app,dialog});
let data=fresh(),device=[],running=[],scanBusy=false,polling=false,detected=false,issue='',loadWarning='',preview=null,chooser=null,autoTimer,mainTray;
const windows={},roles=new Map();
const known=()=>[...defaults,...device.filter(x=>!defaults.some(a=>a.id===x.id))];
function source(id){return data.web[id]?null:data.sources[id]||device.find(x=>x.id===id)}
const raise=msg=>{throw Error(msg)};
function read(){
 if(!fs.existsSync(file))return;
 try{
   if(fs.statSync(file).size>32*1024*1024)throw Error();
   data=check(JSON.parse(fs.readFileSync(file,'utf8')));
 }catch{
   data=fresh();
   loadWarning='Настройки демо повреждены. Создан новый профиль.';
   fs.renameSync(file,file+'.unreadable-'+Date.now());
 }
}
function save(next){
 check(next);fs.mkdirSync(home,{recursive:true});const temp=file+'.tmp';
 fs.writeFileSync(temp,JSON.stringify(next),'utf8');fs.renameSync(temp,file);data=next;
}
function tile(v){
 const actual=source(v.id);
 return {...v,linked:!!data.sources[v.id],path:actual?.path||'',icon:actual?.icon||'',web:data.web[v.id]||'',running:running.includes(v.id)};
}
function state(){
 const {sources,web,...safe}=data;
 return {...safe,apps:data.apps.map(tile),catalog:known().map(x=>tile({id:x.id,name:x.name,route:routeForApp(data,x.route||'system')})),
    scanBusy,detected,issue,loadWarning,version:app.getVersion()};
}
function emit(channel='sync',value){
 for(const win of Object.values(windows))if(win&&!win.isDestroyed()&&!win.webContents.isLoading())win.webContents.send(channel,value);
}
async function poll(){
 if(polling||!Object.values(windows).some(w=>w&&w.isVisible()&&!w.isMinimized()))return;
 polling=true;
 try{
   const list=data.apps.map(a=>({id:a.id,path:source(a.id)?.path})).filter(v=>v.path);
   const fresh=await catalog.running(list);
   if(JSON.stringify(fresh)!==JSON.stringify(running)){running=fresh;emit('live',fresh)}
 }catch{running=[];emit('live',[])}
 finally{polling=false}
}
async function scan(){
 if(scanBusy)return;
 scanBusy=true;issue='';emit('device');
 try{device=await catalog.discover();detected=true}
 catch{issue='Автопоиск недоступен. Можно выбрать файл вручную.'}
 finally{scanBusy=false;emit('device');void poll()}
}
function show(role='main',page=''){
 const w=windows[role]||make(role);if(w.isMinimized())w.restore();
 if(!w.webContents.isLoading()){if(role==='widget')w.showInactive();else{w.show();w.focus()}if(page)w.webContents.send('page',page)}
 else w.once('ready-to-show',()=>{if(!w.isDestroyed()){if(role==='widget')w.showInactive();else w.show();if(page)w.webContents.send('page',page)}});
 return w;
}
function make(role){
 const widget=role==='widget',mini=role==='mini';
 const area=screen.getPrimaryDisplay().workArea;
 const size=widget?{width:62,height:88,x:area.x+8,y:area.y+Math.round(area.height/2)-44}:mini?{width:380,height:310}:{width:Math.min(1060,area.width),height:Math.min(744,area.height),minWidth:Math.min(880,area.width),minHeight:Math.min(590,area.height)};
 const w=new BrowserWindow({...size,title:widget?'Виджет · Demo':mini?'Mini · Demo':'Companion Demo',icon:ico,show:false,frame:false,autoHideMenuBar:true,backgroundColor:mini||widget?'#00000000':'#10131f',transparent:mini||widget,resizable:!mini&&!widget,skipTaskbar:widget,alwaysOnTop:widget||(mini&&data.prefs.top),
 webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,webviewTag:false,devTools:false,spellcheck:false,backgroundThrottling:true}});
 windows[role]=w;roles.set(w.webContents.id,role);
 const id=w.webContents.id;
 w.webContents.setWindowOpenHandler(()=>({action:'deny'}));
 w.webContents.on('will-navigate',e=>e.preventDefault());
 w.webContents.on('will-attach-webview',e=>e.preventDefault());
 w.on('closed',()=>{roles.delete(id);delete windows[role];if(role==='main')app.quit()});
 if(widget||mini)w.on('close',e=>{if(!app.isQuitting){e.preventDefault();w.hide();if(widget&&data.prefs.widget){const next=structuredClone(data);next.prefs.widget=false;save(next);emit()}}});
 w.loadFile(path.join(__dirname,'index.html'),{query:{role}});
 return w;
}
function syncWidgets(){
 if(data.prefs.widget){if(!windows.widget?.isVisible())show('widget')}
 else windows.widget?.hide();
 windows.mini?.setAlwaysOnTop(data.prefs.top);
}
function adjust(w,width,height){
 const bounds=w.getBounds(),area=screen.getDisplayMatching(bounds).workArea;
 height=Math.min(height,area.height);
 w.setBounds({width,height,x:Math.max(area.x,Math.min(bounds.x,area.x+area.width-width)),y:Math.max(area.y,Math.min(bounds.y,area.y+area.height-height))});
}
function auto(){
 clearTimeout(autoTimer);const fault=data.fault;
 if(!fault||!data.prefs[fault==='main'?'restoreMain':'restoreAi'])return;
 autoTimer=setTimeout(()=>{if(data.fault===fault){const next=structuredClone(data);next.fault='';log(next,'Автовосстановление сработало в демо');save(next);emit()}},15000);
}
const filter=[{name:'Профиль Companion Demo',extensions:['companion']}];
async function handle(w,role,k,d){
 if(k==='state')return state();
 if(k==='frame'){
  switch(d.name){
    case 'close':w.close();break;
    case 'min':w.minimize();break;
    case 'max':if(role==='main')w.isMaximized()?w.unmaximize():w.maximize();break;
    case 'show':show('main',d.page||'overview');break;
    case 'mini':show('mini');break;
    case 'tray':if(mainTray)w.hide();else w.minimize();break;
    case 'expand':if(role==='widget')adjust(w,d.value?286:62,d.value?194:88);break;
    case 'resize':if(role==='mini'&&Number.isInteger(d.value))adjust(w,380,Math.max(244,Math.min(d.value,548)));break;
    case 'quit':app.quit();break;
  }
  return null;
 }
 if(role!=='main'&&!['launch','toggle','pref','scenario'].includes(k))raise('Открой настройки демо.');
 if(k==='scan'){void scan();return null}
 if(k==='inspect'){
   const domain=normalizeSite(d.value);
   const route=data.prefs.sites?routeFor(domain,data.sites):'system';
   return {domain,route,ok:route==='system'||(data.online[route]&&data.fault!==route)};
 }
 if(k==='choose'){
   chooser=await catalog.choose(w);
   return chooser?{...chooser}:null;
 }
 if(k==='preview'){
   preview=null;
   const open=await dialog.showOpenDialog(w,{title:'Импорт профиля демо',properties:['openFile'],filters:filter});
   if(open.canceled)return null;
   const p=open.filePaths[0];
   if(path.extname(p).toLowerCase()!=='.companion'||fs.statSync(p).size>131072)raise('Выбери профиль .companion до 128 КБ.');
   preview=parseProfile(fs.readFileSync(p,'utf8'));return preview;
 }
 if(k==='export'){
   const content=serializeProfile(data);
   const saved=await dialog.showSaveDialog(w,{title:'Сохранить профиль',defaultPath:'Team.companion',filters:filter});
   if(saved.canceled)return false;
   if(path.extname(saved.filePath).toLowerCase()!=='.companion')raise('Используй расширение .companion.');
   fs.writeFileSync(saved.filePath,content,'utf8');return true;
 }
 if(k==='report'){
   const text=['Companion Demo '+app.getVersion(),'Windows '+process.arch,'Сетевые данные являются демонстрационными.',
    'Серверов — '+data.servers.length,'Приложений — '+data.apps.length,'Правил — '+data.sites.length,
    ...data.logs.slice(0,10).map(x=>new Date(x.time).toISOString()+' '+x.text)].join('\r\n');
   if(d.copy)clipboard.writeText(text);return text;
 }
 if(k==='launch'){
   const a=data.apps.find(x=>x.id===d.id);if(!a)raise('Приложение не найдено.');
   const sourceRow=source(d.id),web=data.web[a.id];
   if(!sourceRow&&!web)raise('Выбери файл программы в настройках.');
   const url=web?'https://'+normalizeSite(web)+'/':'';
   const answer=await dialog.showMessageBox(w,{type:'question',buttons:['Отмена',web?'Открыть сайт':'Запустить'],cancelId:0,defaultId:0,
    title:'Companion Demo',message:'Открыть «'+a.name+'» через Windows?',detail:(url||sourceRow.path)+'\n\nЭто реальный запуск. Демо не применяет выбранный VPS. Сохранятся обычные настройки Windows и программы.'});
   if(answer.response!==1)return false;
   if(!data.apps.includes(a)||sourceRow!==source(d.id)||web!==data.web[a.id])raise('Настройки изменились. Повтори запуск.');
   if(web)await shell.openExternal(url);else await catalog.launch(sourceRow);
   setTimeout(poll,1900);return true;
 }
 let next=structuredClone(data);
 if(k==='import'){if(!preview)raise('Сначала выбери профиль.');applyProfile(next,preview);preview=null;if(next.step!==4)next.step=3}
 else if(k==='reset'){next=fresh();preview=null;chooser=null;loadWarning=''}
 else if(k==='add'){
   const actual=known().find(x=>x.id===d.id);
   if(!actual&&(!chooser||chooser.id!==d.id))raise('Выбери приложение заново.');
   if(chooser?.id===d.id){
     if(next.apps.some(a=>source(a.id)?.path?.toLowerCase()===chooser.path.toLowerCase()))raise('Этот файл уже есть в списке приложений.');
     next.sources[d.id]=chooser;
   }
   action(next,k,d);chooser=null;
 }
 else if(k==='attach'){
    if(!chooser||chooser.id!==d.choice||!next.apps.some(a=>a.id===d.id))raise('Выбери файл ещё раз.');
    if(next.apps.some(a=>a.id!==d.id&&source(a.id)?.path?.toLowerCase()===chooser.path.toLowerCase()))raise('Файл уже привязан к другой программе.');
    next.sources[d.id]=chooser;delete next.web[d.id];chooser=null;
 }
 else action(next,k,d);
 save(next);if(['fault','restore','toggle','reset','import','mode'].includes(k)||k==='pref'&&d.key.startsWith('restore'))auto();
 emit('sync',role);if(k==='pref'||k==='reset')syncWidgets();
 if(['add','attach','remove','import','reset'].includes(k))void poll();
 return state();
}
ipcMain.handle('demo',async(e,k,d={})=>{
 const role=roles.get(e.sender.id);
 if(!role||e.senderFrame!==e.sender.mainFrame||!d||typeof d!=='object'||typeof k!=='string')return {ok:false};
 try{return {ok:true,result:await handle(windows[role],role,k,d)}}
 catch(err){return {ok:false,error:/^[А-ЯЁа-яё]/.test(err.message)?err.message:'Не удалось выполнить действие. Проверь файл или параметры.'}}
});
app.on('before-quit',()=>{app.isQuitting=true;clearTimeout(autoTimer)});
app.on('second-instance',()=>{if(app.isReady())show()});
app.on('window-all-closed',()=>app.quit());
app.whenReady().then(()=>{
 read();Menu.setApplicationMenu(null);
 session.defaultSession.setPermissionRequestHandler((_web,_permission,cb)=>cb(false));
 session.defaultSession.setPermissionCheckHandler(()=>false);
 session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_details,cb)=>cb({cancel:true}));
 show();syncWidgets();auto();
 try{
   mainTray=new Tray(nativeImage.createFromPath(ico));mainTray.setToolTip('Companion Demo · 1.0.0');
   mainTray.on('click',()=>show());
   mainTray.setContextMenu(Menu.buildFromTemplate([{label:'Companion Demo',click:()=>show()},{label:'Открыть Mini',click:()=>show('mini')},{type:'separator'},{label:'Выйти из демо',click:()=>app.quit()}]));
 }catch{}
 void scan();setInterval(poll,11000).unref();
}).catch(()=>{dialog.showErrorBox('Companion Demo','Не удалось запустить демо. Проверь доступ к отдельной папке настроек Companion Demo.');app.quit()});
}
