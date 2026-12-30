'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { NotchController, cardHeight } = require('../src/notch.cjs');

function fakeWindow(options) {
  return Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(), bounds: options, visible: false, destroyed: false,
    isDestroyed() { return this.destroyed; },
    setAlwaysOnTop() {}, setVisibleOnAllWorkspaces() {},
    setShape(shape) { this.shape = shape; },
    setBounds(bounds) { this.bounds = bounds; },
    getBounds() { return this.bounds; },
    showInactive() { this.visible = true; },
    hide() { this.visible = false; },
    destroy() { this.destroyed = true; this.visible = false; }
  });
}

function fixture(t) {
  let cursor = { x: 5, y: 5 };
  const displays = [
    { id: 3, scaleFactor: 1.25, bounds: { x:-1280, y:-100, width:1280, height:1024 },
      workArea: { x:-1280, y:-100, width:1280, height:984 } },
    { id: 7, scaleFactor: 1, bounds: { x:0, y:0, width:1920, height:1080 },
      workArea: { x:0, y:30, width:1880, height:1050 } }
  ];
  const saved = { '3': { pinned:false,verticalPosition:.5 }, '7':{ pinned:true,verticalPosition:0 } };
  const timers = new Map();
  const menus = [];
  const controller = new NotchController({
    platform: 'win32',
    clock: { now: () => 10000, setInterval: () => 1, clearInterval() {},
      setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout(fn) { timers.delete(fn); } },
    screen: { getAllDisplays:() => displays, getCursorScreenPoint: () => cursor },
    createWindow:fakeWindow, preferences:() => saved, save:(key,value) => { saved[key] = value; },
    contextMenu:win => menus.push(win), changed() {}, onError:assert.fail
  });
  controller.setEnabled(true);
  t.after(() => controller.dispose());
  return {
    displays, saved, controller, menus,
    move(x,y) { cursor = { x, y }; controller.poll(); },
    flush(ms = Infinity) {
      for (const [fn, delay] of timers) if (delay <= ms) { timers.delete(fn); fn(); }
    }
  };
}

test('Mini card keeps one empty row, room for three visible tasks, and scrolls after six', () => {
  assert.equal(cardHeight(0, false), 78);
  assert.equal(cardHeight(0, true), 78);
  assert.equal(cardHeight(3, true), 132);
  assert.equal(cardHeight(6, true), 213);
  assert.equal(cardHeight(100, true), 213);
});

test('Mini has independent work areas and hover including the gap between tab and card', t => {
  const { controller, move, flush, menus, displays } = fixture(t);
  controller.updateTasks(3, true);
  const [left, leftCard, right, rightCard] = controller.windows();
  assert.deepEqual(left.shape, [{ x:48, y:0, width:8, height:54 }]);
  assert.deepEqual(left.getBounds(), { x:-56, y:385, width:56, height:54 });
  assert.deepEqual(leftCard.getBounds(), { x:-289, y:346, width:244, height:132 });
  assert.equal(right.getBounds().x + right.getBounds().width, 1880);
  assert.equal(rightCard.getBounds().y, 36);
  assert.equal(rightCard.visible, true);
  assert.equal(leftCard.visible, false);
  move(0, 412);
  assert.equal(leftCard.visible, false);
  move(-15, 410);
  assert.equal(leftCard.visible, false);
  move(-4, 410);
  assert.deepEqual(left.shape, [{ x:20, y:0, width:36, height:54 }]);
  assert.equal(leftCard.visible, true);
  move(-40, 415);
  flush();
  assert.equal(leftCard.visible, true);
  move(-200, 410);
  leftCard.webContents.emit('context-menu');
  assert.deepEqual(menus, [leftCard]);
  controller.action(leftCard.webContents, 'toggleWidgetPinned', {});
  assert.equal(controller.snapshot(leftCard.webContents).widgetPinned, true);
  controller.action(leftCard.webContents, 'toggleWidgetPinned', {});
  assert.equal(controller.snapshot(leftCard.webContents).widgetPinned, false);
  assert.equal(leftCard.visible, true);
  move(-330, 410);
  flush();
  assert.equal(leftCard.visible, false);
  assert.deepEqual(left.shape, [{ x:48, y:0, width:8, height:54 }]);
  assert.equal(rightCard.visible, true);
  displays.shift();
  controller.syncDisplays();
  assert.equal(left.destroyed && leftCard.destroyed, true);
  assert.equal(controller.windows().length, 2);
});

test('Auto-fold shrinks the hit area after dismissal, cancels on re-entry and respects the other monitor', t => {
  const { controller, move, flush, saved } = fixture(t);
  const [tab, card, other, pinnedCard] = controller.windows();
  const expanded = () => controller.snapshot(tab.webContents).widgetExpanded;
  move(-9, 410);
  assert.equal(expanded(), false);
  move(-8, 410);
  assert.equal(expanded(), true);
  move(0, 410);
  flush(240);
  assert.equal(card.visible, false);
  assert.equal(expanded(), true);
  move(-19, 410);
  flush();
  assert.equal(card.visible, true);
  move(0, 410);
  flush(420);
  controller.updateTasks(5, true);
  controller.syncDisplays();
  assert.equal(expanded(), false);
  assert.deepEqual(tab.shape, [{x:48,y:0,width:8,height:54}]);
  assert.equal(pinnedCard.visible, true);
  assert.equal(other.shape[0].width, 36);
  assert.equal(saved['3'].pinned, false);
  move(-20, 410);
  assert.equal(expanded(), false);
  move(-1, 410);
  assert.equal(card.visible, true);
  controller.setEnabled(false);
  controller.setEnabled(true);
  assert.equal(expanded(), false);
  assert.equal(pinnedCard.visible, true);
});

test('Minus folds a pinned panel immediately, even under the pointer, until it leaves and returns', t => {
  const { controller, move, flush, saved, displays } = fixture(t);
  const [,,tab, card] = controller.windows();
  move(1879, 55);
  controller.action(card.webContents, 'collapseWidget', {});
  assert.equal(saved['7'].pinned, false);
  assert.deepEqual(tab.shape, [{x:48,y:0,width:8,height:54}]);
  move(1879, 55);
  flush();
  assert.equal(card.visible, false);
  move(1860, 55);
  assert.equal(card.visible, false);
  move(1879, 55);
  assert.equal(card.visible, true);
  assert.equal(tab.shape[0].width, 36);
  displays[1].id = 8;
  controller.syncDisplays();
  assert.equal(controller.windows()[2].shape[0].width, 8);
  assert.equal(controller.windows()[3].visible, false);
});

test('Dragging a pinned tab preserves pin, clamps position to work area and suppresses a stray click', t => {
  const { controller, saved, move } = fixture(t);
  const [left, card] = controller.windows();
  const action = (name, payload = {}) => controller.action(left.webContents, name, payload);
  action('toggleWidgetPinned');
  assert.equal(saved['3'].pinned, true);
  action('widgetDrag', { phase:'start',deltaY:0 });
  assert.equal(card.visible, false);
  action('widgetDrag', { phase:'move',deltaY:5000 });
  action('widgetDrag', { phase:'end',deltaY:5000 });
  action('toggleWidgetPinned');
  assert.equal(left.getBounds().y + left.getBounds().height, 884);
  assert.equal(card.visible, true);
  assert.equal(saved['3'].pinned, true);
  assert.equal(saved['3'].verticalPosition, (884 - 27 + 100) / 1024);
  assert.equal(saved['7'].verticalPosition, 0);
  controller.action(card.webContents, 'collapseWidget', {});
  assert.equal(saved['3'].pinned, false);
  move(-8, 860);
  assert.equal(card.visible, false);
  move(-400, 860);
  move(-8, 860);
  assert.equal(card.visible, true);
  controller.setEnabled(false);
  assert.equal(controller.windows().every(win => !win.visible), true);
});
