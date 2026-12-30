'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

let chromium;
try { ({chromium} = require('playwright')); } catch {}
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

test('Mini quota colors, accessible values and folded warning follow both periods without hiding task status', {
  skip: !chromium || !fs.existsSync(chrome) ? 'Requires Playwright and local Chrome' : false
}, async t => {
  const browser = await chromium.launch({executablePath:chrome, headless:true, args:['--disable-background-networking']});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:406,height:350}, offline:true, reducedMotion:'reduce'});
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    window.companion = {
      onState: cb => {window.push = cb;},
      getState: () => new Promise(() => {}),
      action: async () => ({ok:true})
    };
  });
  const open = file => page.goto(pathToFileURL(path.resolve(__dirname, '../src', file)).href);
  const update = (theme,primary,secondary,status='ready',extra={}) => page.evaluate(state => window.push(state), {
    settings:{theme}, mini:{glass:true}, codexRoute:{enabled:true, connection:'connected'},
    codexConnected:true, connection:'connected', cisco:{status:'disconnected'},
    tasks:{status:'ready', items:[{id:'test', title:'Подтверждение', status:'ask'}]},
    usage:{status, data:{buckets:[{id:'codex',primary:{remaining:primary,windowMinutes:300},secondary:{remaining:secondary,windowMinutes:10080}}]}},
    widgetRole:'card', widgetCardVisible:true, widgetExpanded:true, ...extra
  });
  const get = selector => page.locator(selector);
  const css = (selector, prop, pseudo) => get(selector).evaluate((e, [key,part]) => getComputedStyle(e,part)[key], [prop,pseudo]);
  const colors = {
    dark:{low:'rgb(255, 193, 102)', amber:'rgb(255, 193, 102)', red:'rgb(255, 146, 134)'},
    light:{low:'rgb(150, 82, 0)', amber:'rgb(197, 119, 5)', red:'rgb(200, 57, 51)'}
  };
  await open('index.html');
  for (const theme of ['light','dark']) {
    const {low,amber,red} = colors[theme];
    await update(theme,31,16);
    const normal = await css('.cc-session b','color');
    assert.equal(await css('.cc-week b','color'),low);
    await update(theme,30,15);
    assert.equal(await css('.cc-session b','color'),low);
    assert.equal(await css('.cc-session circle+circle','stroke'),amber);
    assert.equal(await css('.cc-week b','color'),red);
    assert.equal(await css('.cc-week circle+circle','stroke'),red);
    assert.match(await get('.cc-week').getAttribute('aria-valuetext'),/15%.*Критически/);
    await update(theme,0,100);
    assert.equal(await css('.cc-session b','color'),red);
    assert.match(await get('.cc-session').getAttribute('aria-valuetext'),/исчерпан/);
    assert.equal(await css('.cc-week b','color'),normal);
    await update(theme,null,10,'stale');
    assert.equal(await get('.cc-meter:is(.low,.depleted)').count(),0);
    assert.equal(await get('.cc-session').getAttribute('aria-valuenow'),null);
    assert.equal(await get('.cc-session b').textContent(),'—');
    assert.match(await get('.cc-week').getAttribute('aria-valuetext'),/Устарело/);
  }
  await open('widget.html');
  for (const theme of ['light','dark']) {
    const {low,amber,red} = colors[theme];
    await page.setViewportSize({width:244,height:78});
    await update(theme,30,15);
    assert.equal(await css('#primary b','color'),low);
    assert.equal(await css('#primary i','backgroundColor'),amber);
    assert.equal(await css('#secondary b','color'),red);
    assert.equal(await css('#secondary i','backgroundColor'),red);
    assert.match(await get('#secondary .track').getAttribute('aria-valuetext'),/Критически/);
    await update(theme,12,30,'stale');
    assert.equal(await get('.meter:is(.low,.depleted)').count(),0);
    await page.setViewportSize({width:56,height:54});
    const notch = {widgetRole:'notch',widgetCardVisible:false};
    await update(theme,15,60,'ready',notch);
    assert.equal(await css('#widget-value','color'),red);
    assert.equal(await css('#widget-ring-fill','stroke'),red);
    assert.equal(await get('#task-badge[data-state=ask]').isVisible(),true);
    await update(theme,30,15,'ready',notch);
    assert.equal(await css('#widget-value','color'),low);
    assert.equal(await css('#widget-ring-fill','stroke'),amber);
    const folded = {...notch,widgetExpanded:false};
    await update(theme,44,15,'ready',folded);
    assert.equal(await css('#widget-button','backgroundColor','::after'),red);
    assert.equal(await css('#widget-button','backgroundColor','::before'),'rgb(245, 168, 56)');
    assert.equal((await get('#widget-button').boundingBox()).width,8);
    await update(theme,30,44,'ready',folded);
    assert.equal(await css('#widget-button','backgroundColor','::after'),amber);
    for (const args of [[31,31,'ready'],[15,30,'stale'],[null,null,'error']]) {
      await update(theme,...args,folded);
      assert.equal(await css('#widget-button','content','::after'),'none');
    }
  }
  assert.deepEqual(errors,[]);
});
