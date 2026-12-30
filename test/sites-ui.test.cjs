'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {pathToFileURL} = require('node:url');
const {GROUPS, defaults} = require('../src/site-rules.cjs');
let chromium;
try { ({chromium}=require('playwright')); } catch {}
const chrome=process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

test('Sites settings use draft rules, preserve input across broadcasts and save once', {
  skip: !chromium || !fs.existsSync(chrome) ? 'Requires Playwright and local Chrome' : false
}, async t=>{
  const browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:406,height:750},offline:true,reducedMotion:'reduce'});
  const errors=[];
  page.setDefaultTimeout(3000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',e=>{if(e.type()==='error') errors.push(e.text());});
  await page.addInitScript(({groups,rules})=>{
    const state=window.fake={settings:{theme:'dark'}, codexConnected:true, connection:'connected',codexRoute:{enabled:true,connection:'connected'},
      mini:{glass:true}, cisco:{status:'connected'}, tasks:{items:[]},usage:{status:'empty'},
      sites:{enabled:false,active:false,busy:false,waiting:'',error:'',count:9,copilot:'ai'}};
    window.saves=[];
    window.checks=[];
    const read=()=>structuredClone({ok:true,sites:state.sites,groups,rules});
    window.companion={getState:async()=>state,onState:cb=>{window.send=cb;},action:async (name,payload)=>{
      if(name==='sitesRead'||name==='sitesRefresh') return read();
      if(name==='sitesSave'){
        window.saves.push(structuredClone(payload));
        await new Promise(resolve=>setTimeout(resolve,120));
        if(window.fail) return {ok:false,error:'Не удалось сохранить настройки сайтов.'};
        const {enabled}=payload;
        Object.assign(state.sites,{enabled,active:enabled,count:10});
        rules=structuredClone(payload.rules);
        window.send(state);
        return read();
      }
      if(name==='sitesCheck') {
        window.checks.push(structuredClone(payload));
        if(payload.input.endsWith('.internal'))return {ok:false,error:'Рабочие и локальные адреса используют правила Windows.'};
        return {ok:true,host:payload.input,route:payload.rules.custom.find(c=>c.host===payload.input)?.route || 'normal'};
      }
      return {ok:true};
    }};
  },{groups:GROUPS,rules:defaults()});
  await page.goto(pathToFileURL(path.resolve(__dirname,'../src/index.html')).href);
  const get=s=>page.locator(s);
  const shot=async id=>{
    const h=await get('.cc-shell').evaluate(e=>e.scrollHeight);
    assert(h<=750,id+' height: '+h);
    if(process.env.SITES_SHOTS)await get('.cc-shell').screenshot({path:path.join(process.env.SITES_SHOTS,'sites-'+id+'.png')});
  };
  const tab=key=>get('[data-sites-tab='+key+']').click();
  await get('[data-do=copilot]').click({button:'right'});
  await get('[data-do=profile]').click();
  await get('.sites-row').first().waitFor();
  assert.equal(await get('#sites-search').inputValue(),'Copilot');
  assert.equal(await get('.sites-name').textContent(),'Microsoft Copilot');
  await get('[data-do=back]').first().click();
  await get('[data-do=prefs]').click();
  await shot('prefs');
  await get('[data-go=sites]').first().click();
  await get('.sites-row').first().waitFor();
  assert.equal(await get('.sites-row').count(),21);
  assert.equal(await get('[aria-label="Маршрут для Microsoft Copilot"]').inputValue(),'ai');
  await shot('dark');
  await get('#sites-search').fill('ytimg');
  assert.equal(await get('.sites-name').textContent(),'YouTube');
  await get('#sites-list select').selectOption('ai');
  await page.evaluate(()=>{window.fake.settings.theme='light';window.send(window.fake)});
  assert.equal(await get('#sites-search').inputValue(),'ytimg');
  assert.equal(await get('#sites-list select').inputValue(),'ai');
  await get('#sites-search').fill('');
  await shot('light');
  await tab('custom');
  const input=get('#sites-domain');
  await input.fill('https://user:pwd@example.org/path');
  await get('#sites-add').click();
  assert.equal(await page.evaluate(()=>window.checks.length),0);
  assert(await get('#sites-message').isVisible());
  await input.fill('https://example.org/some/file?test=1');
  await get('#sites-inputs select').selectOption('ai');
  await input.press('Enter');
  assert.equal(await get('.sites-name').textContent(),'example.org');
  assert.equal(await page.evaluate(()=>window.checks[0].input),'example.org');
  await get('#sites-list select').selectOption('normal');
  await input.fill('docs.example.org');
  await get('#sites-add').click();
  assert.equal(await get('.sites-row').count(),2);
  await shot('custom');
  await tab('check');
  await input.fill('https://docs.example.org/path');
  await get('#sites-check').click();
  assert.equal(await get('.sites-result').textContent(),'VPS для AI');
  assert.equal(await page.evaluate(()=>window.checks.at(-1).rules.groups.youtube),'ai');
  await shot('check');
  await tab('custom');
  await get('.sites-remove').last().click();
  assert.equal(await get('.sites-row').count(),1);
  await get('#sites-refresh').click();
  assert.equal(await get('.sites-row').count(),1);
  await page.evaluate(()=>{window.fail=true;});
  await get('#sites-save').click();
  await get('#sites-message').waitFor();
  assert.equal(await get('.sites-row').count(),1);
  await page.evaluate(()=>{window.fail=false;document.querySelector('#sites-enabled').click();document.querySelector('#sites-enabled').click();});
  await page.waitForFunction(()=>window.fake.sites.enabled);
  assert.equal(await page.evaluate(()=>window.saves.length),2);
  assert(await get('#sites-save').isDisabled());
  await tab('groups');
  await page.evaluate(()=>{window.fake.settings.theme='dark';window.send(window.fake);});
  await shot('active');
  await page.evaluate(()=>{Object.assign(window.fake.sites,{active:false,waiting:'Подключи основной VPS и VPS для AI.'});window.send(window.fake)});
  await shot('waiting');
  await page.evaluate(()=>{Object.assign(window.fake.sites,{waiting:'',error:'Не удалось получить правила Windows. Проверь подключение к рабочей сети.'});window.send(window.fake)});
  await shot('error');
  await get('#sites-enabled').click();
  await page.waitForFunction(()=>!window.fake.sites.enabled);
  assert.deepEqual(errors,[]);
});
