'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');

let chromium;
try { ({ chromium } = require('playwright')); } catch {}
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const file = pathToFileURL(path.resolve(__dirname, '../src/widget.html')).href;

function fixture() {
  const now = Date.now();
  return {
    widgetRole: 'card', widgetCardVisible: true, widgetExpanded: true, widgetPinned: true,
    settings: { theme: 'dark' }, codexConnected: true,
    tasks: { status: 'ready', items: [
      { id: 'a', status: 'ask', title: 'Обновление Компаньона', startedAt: now - 124000 },
      { id: 'b', status: 'work', title: 'Сводка по проекту', startedAt: now - 79000 },
      { id: 'c', status: 'done', title: 'Иконки для меню', startedAt: now - 52000, completedAt: now - 10000 }
    ] },
    usage: { status: 'ready', data: { buckets: [
      { id: 'other', primary: { remaining: 91 } },
      { id: 'codex', primary: { remaining: 78, windowMinutes: 300 }, secondary: { remaining: 42, windowMinutes: 10080 } }
    ] } }
  };
}

test('Mini widget renders real quota, task state, elapsed time and guarded actions', {
  skip: !chromium || !fs.existsSync(chrome) ? 'Requires Playwright and local Chrome (CHROME_PATH)' : false
}, async t => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width:244, height:132 }, reducedMotion: 'reduce', offline:true });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  const state = fixture();
  await page.addInitScript(initial => {
    window.calls = [];
    window.companion = {
      getState: async () => initial,
      action: async (name,payload) => { window.calls.push([name,payload]); return { ok:true }; },
      onState: cb => { window.push = cb; }
    };
  }, state);
  await page.goto(file);
  const update = patch => page.evaluate(s => window.push(s), { ...state, ...patch });
  const get = selector => page.locator(selector);
  const screenshot = async () => {
    if (process.env.WIDGET_PREVIEW) console.log('preview=' + (await page.screenshot({ omitBackground:true })).toString('base64'));
  };
  assert.deepEqual(await get('.meter b').allTextContents(), ['78%', '42%']);
  assert.deepEqual(await get('.period').allTextContents(), ['5 ч', 'Неделя']);
  assert.deepEqual(await get('.task-icon').evaluateAll(nodes => nodes.map(n => n.dataset.state)), ['ask','work','done']);
  assert.match(await get('.task-row').first().getAttribute('title'), /Нужно подтверждение/);
  assert.equal(await get('time').last().textContent(), '00:42');
  assert.equal(await get('#task-list').evaluate(el => el.clientHeight), 81);
  assert.equal(await get('#task-list').evaluate(el => el.scrollHeight), 81);
  assert.equal(await get('.period').evaluateAll(nodes => nodes.every(n => n.scrollWidth <= n.clientWidth)), true);
  await screenshot();
  await get('.task-row').nth(1).click();
  await get('#pin-button').click();
  await get('#collapse-button').click();
  assert.deepEqual(await page.evaluate(() => calls.map(c => c[0])), ['openTask', 'toggleWidgetPinned', 'collapseWidget']);
  assert.equal(await page.evaluate(() => calls[0][1].id), 'b');

  await update({ settings:{theme:'light'}, mini:{glass:false}, tasks:{status:'ready',items:[
    {id:'x',title:'<img src=bad>',status:'work'}
  ]} });
  assert.equal(await get('.task-title').textContent(), '<img src=bad>');
  assert.equal(await get('time').textContent(), '—');
  assert.equal(await get('html[data-theme=light][data-glass=off]').count(), 1);
  await update({ tasks:{status:'ready',items:Array.from({length:11},(_,i) => ({id:String(i),title:'Task '+i}))} });
  assert.equal(await get('#task-list').evaluate(n => n.scrollHeight), 11 * 27);

  await page.setViewportSize({width:56,height:54});
  const notch = patch => update({widgetRole:'notch',...patch});
  await notch();
  assert.deepEqual(await get('#widget-button').boundingBox(), {x:20,y:0,width:36,height:54});
  assert.equal(await get('#widget-button img').evaluate(n => n.naturalWidth > 0), true);
  assert.equal(await get('#widget-value').textContent(), '78%');
  assert.equal(await get('body.working #task-badge[data-state=ask]').isVisible(), true);
  await screenshot();
  await get('#widget-button').click();
  assert.equal(await page.evaluate(() => calls.at(-1)[1].id), 'a');
  const folded = {widgetExpanded:false, widgetCardVisible:false, widgetPinned:false};
  await notch(folded);
  assert.deepEqual(await get('#widget-button').boundingBox(), {x:48,y:0,width:8,height:54});
  assert.equal(await get('#widget-button').getAttribute('aria-expanded'), 'false');
  for (const selector of ['.orbit', '#widget-value', '#task-badge', '#card-panel']) {
    assert.equal(await get(selector).isVisible(), false);
  }
  await screenshot();
  await page.mouse.move(52, 26);
  await page.mouse.down();
  await notch({ widgetPinned:false });
  await page.mouse.up();
  assert.equal(await page.evaluate(() => calls.at(-1)[0]), 'toggleWidgetPinned');
  assert.deepEqual(await get('#widget-button').boundingBox(), {x:20,y:0,width:36,height:54});
  assert.equal(await get('#widget-value').isVisible(), true);
  assert.equal(await get('#widget-button').getAttribute('aria-expanded'), 'true');
  await get('#widget-button').click();
  assert.equal(await page.evaluate(() => calls.at(-1)[1].id), 'a');
  await notch({tasks:{status:'ready',items:[state.tasks.items[2]]}});
  assert.equal(await get('body:not(.working) #task-badge[data-state=done]').isVisible(), true);
  await notch({tasks:{status:'stale',items:state.tasks.items},usage:{status:'error'}});
  assert.equal(await get('#task-badge').isVisible(), false);
  assert.equal(await get('#widget-value').textContent(), '—');
  await page.mouse.move(30,10);
  await page.mouse.down();
  await page.mouse.move(1,30);
  await page.mouse.up();
  await page.waitForFunction(() => window.calls.at(-1)[1]?.phase === 'end');
  assert.deepEqual(await page.evaluate(() => calls.slice(-3).map(c => c[1]?.phase)), ['start','move','end']);
  assert.deepEqual(errors, []);
});
