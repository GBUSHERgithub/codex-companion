'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), fs = require('node:fs');
const {pathToFileURL} = require('node:url');
let chromium;
try { ({chromium}=require('playwright')); } catch {}
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

test('Mini opens the right routing controls, handles real IPC values and never restarts on ordinary clicks', {
  skip: !chromium||!fs.existsSync(chrome)?'Requires Playwright and local Chrome':false
}, async t=>{
  const browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:406,height:760},offline:true,reducedMotion:'reduce'});
  page.setDefaultTimeout(2800);
  const errors=[];
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
  page.on('console',m=>{if (m.type()==='error') errors.push(m.text())});
  await page.addInitScript(()=>{
    const now=Date.now(), q={ms:44,samples:Array.from({length:60},(_,i)=>({ms:30+(i%7)+14*Math.sin(i/6),at:now-(60-i)*30000})),
      outages:[{at:now-1250000,durationMs:5000}]};
    const settings={theme:'dark',server:{host:'192.0.2.1',port:22,username:'admin'},showWidget:true};
    const s=window.fixture={version:'0.5.4',settings,connection:'connected',hasPassword:true,serverFingerprint:'SHA256:main',codexConnected:true,
      sites:{enabled:true,active:true,copilot:'ai'},
      codexRoute:{enabled:true,connection:'connected',server:{host:'192.0.2.2',port:2200,username:'tester'},hasPassword:true,fingerprint:'SHA256:ai'},
      mini:{autoAI:true,autoMain:true,glass:true},cisco:{status:'disconnected',configured:true,username:'user',server:'vpn.example',hasPassword:true,hasTotp:true},
      usage:{status:'ready',data:{buckets:[{id:'codex',primary:{remaining:78,windowMinutes:300,resetsAt:now/1000+300},secondary:{remaining:42,windowMinutes:10080,resetsAt:now/1000+150000}}]}},
      tasks:{status:'ready',items:[{status:'work',id:'test'}]},apps:{codex:true,discord:true,copilot:true,copilotOpen:true},quality:{ai:q,main:{...q,ms:100},events:[
        {at:now,title:'Связь восстановлена',where:'ai',error:false,more:'Сервер снова доступен'},
        {at:now-13000,title:'Обрыв',where:'main',error:true,more:'Нет подключения'}
      ]}};
    let changed;
    window.calls=[];
    window.companion={
      getState:async()=>s,onState:cb=>{changed=cb;window.send=cb;},
      action:async(name,payload={})=>{
        window.calls.push({name,payload});
        if(name==='connectSeparateCodex'&&!payload.approval) return {ok:false,guard:{body:'В работе две задачи. Они могут прерваться.',label:'Перезапустить',token:'test'}};
        if(name==='saveMini') s.mini[payload.key]=payload.value;
        if(name==='saveSettings') Object.assign(s.settings,payload);
        if(name==='focusApp') return {ok:true,focused:true,active:true};
        if(name==='probeCodexServer') return {ok:true,fingerprint:'SHA256:ai',challenge:'ticket'};
        if(name==='measure') return {ok:true,ms:44};
        if(name!=='miniSize') changed(s);
        return {ok:true};
      }
    };
  });
  await page.goto(pathToFileURL(path.resolve(__dirname,'../src/index.html')).href);
  const tap=s=>page.locator(s+':visible').first().click();
  const act=x=>tap('[data-do='+x+']');
  const go=x=>tap('[data-go='+x+']');
  const back=()=>act('back');
  const get=s=>page.locator(s).first().textContent();
  const shot=async id=>{
    if(!process.env.MINI_SHOTS) return;
    await page.waitForTimeout(100);
    await page.locator('.cc-main').screenshot({path:path.join(process.env.MINI_SHOTS,'actual-'+id+'.png'),omitBackground:false});
  };
  await page.waitForSelector('.cc-app');
  await shot('home');
  assert.equal(await page.locator('.cc-app').count(),5);
  assert.equal(await page.locator('[data-do=copilot]').getAttribute('data-live'),'on');
  assert(await page.locator('[data-do=copilot] img').evaluate(img=>img.complete && img.naturalWidth>0));
  await act('copilot');
  assert.equal(await page.evaluate(()=>window.calls.filter(x=>x.name==='openCopilotApp').length),1);
  assert.equal(await page.evaluate(()=>window.calls.filter(x=>x.name==='openCopilot').length),0);
  await page.locator('[data-do=copilot]').click({button:'right'});
  await shot('copilot');
  assert.equal(await get('.cc-menu-head small'),'VPS для AI');
  assert.equal(await get('[data-do=launch] span'),'Открыть приложение');
  assert.equal(await get('[data-do=restart] span'),'Открыть в браузере');
  await act('restart');
  assert.equal(await page.evaluate(()=>window.calls.filter(x=>x.name==='openCopilot').length),1);
  assert(!await page.evaluate(()=>window.calls.some(x=>/connect|disconnect/i.test(x.name))));
  assert.equal(await get('.cc-session b'),'78%');
  assert.equal(await get('.cc-week b'),'42%');
  const height=await page.locator('.cc-shell').evaluate(e=>e.offsetHeight);
  assert.ok(height<=315 && height>=280,'home height '+height);
  await act('codex');
  assert.equal(await page.evaluate(()=>window.calls.some(x=>x.name==='connectSeparateCodex')),false);
  await page.locator('[data-do=codex]').click({button:'right'});
  await shot('menu');
  await act('restart');
  await shot('guard');
  await act('keep');
  await act('routes');await shot('routes');await act('close');
  await act('prefs'); await shot('prefs');
  await go('ai'); await shot('ai');
  assert.equal(await get('.cc-host'),'192.0.2.2');
  await act('key');assert.equal(await get('#fingerprint'),'SHA256:ai');await act('verify');await back();
  await act('edit'); await page.fill('#password','abc');await shot('edit');await act('save'); await shot('trust');
  await back();await back();
  assert.equal(await page.inputValue('#password'),'');
  await act('password');await shot('password');await back();await back();
  await go('main'); await shot('main');
  assert.equal(await get('.cc-host'),'192.0.2.1');
  await back();await go('quality');await shot('quality');
  await tap('[data-net=main]');
  assert.equal(await get('.cc-lag'),'100 мс');
  await act('auto');
  assert.deepEqual(await page.evaluate(()=>window.fixture.mini),{autoAI:true,autoMain:false,glass:true});
  await back(); await go('journal'); await shot('journal'); await act('errors');
  assert.equal(await page.locator('.cc-events button').count(),1);
  await tap('.cc-events button');await shot('event');await act('copyDiagnostics');await back();await back();
  await go('general'); await shot('general');await back();
  await go('cisco'); await shot('cisco'); await act('editCisco'); await shot('ciscoEdit');await back();await back();
  await tap('[data-setting=glass]'); await back(); await act('theme');await shot('light');
  await page.evaluate(()=>{window.fixture.codexRoute.error='Нет связи';window.fixture.codexRoute.connection='error';window.send(window.fixture)});
  assert.ok(await page.locator('[data-do=prefs] .cc-red').isVisible());
  await shot('error');
  assert.deepEqual(errors,[]);
});
