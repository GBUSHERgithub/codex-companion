'use strict';

// The Windows host exceeds the native minimum and all three widths are multiples
// of four, so the clip edges land on whole pixels at 125%, 150% and 175% DPI.
const METRICS = Object.freeze({ width: 36, restingWidth: 8, height: 54, windowsHostWidth: 56,
  cardWidth: 244, cardChrome: 51, rowHeight: 27, maxRows: 6, gap: 9 });
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const contains = (bounds, point, pad = 0) => point.x >= bounds.x - pad && point.x <= bounds.x + bounds.width + pad &&
  point.y >= bounds.y - pad && point.y <= bounds.y + bounds.height + pad;
function cardHeight(count, loaded) {
  const rows = loaded && Number.isInteger(count) ? clamp(count, 1, METRICS.maxRows) : 1;
  return METRICS.cardChrome + rows * METRICS.rowHeight;
}

class NotchController {
  constructor({ screen, createWindow, preferences, save, changed, contextMenu, onError,
    platform = process.platform, clock = { setInterval, clearInterval, setTimeout, clearTimeout, now: Date.now } }) {
    Object.assign(this, { screen, createWindow, preferences, save, changed, contextMenu, onError, clock });
    this.windowsHost = platform === 'win32';
    this.records = new Map(); this.enabled = false; this.model = { count: 0, loaded: false };
  }
  windows() { return [...this.records.values()].flatMap(record => [record.notch, record.card]); }
  recordFor(sender) { return [...this.records.values()].find(r => r.notch.webContents === sender || r.card.webContents === sender); }
  snapshot(sender) {
    const r = this.recordFor(sender);
    if (!r) return {};
    return { widgetRole: r.notch.webContents === sender ? 'notch' : 'card', widgetExpanded: r.expanded,
      widgetPinned: r.pinned, widgetCardVisible: r.cardVisible };
  }
  setEnabled(enabled) {
    this.enabled = enabled;
    if (!enabled) {
      this.clock.clearInterval(this.pollTimer); this.pollTimer = null;
      for (const r of this.records.values()) {
        this.cancelTimers(r); r.cardVisible = false; r.drag = null;
        r.suppressed = false; r.expanded = r.pinned;
        r.notch.hide(); r.card.hide();
      }
      return;
    }
    this.syncDisplays();
    if (!this.pollTimer) this.pollTimer = this.clock.setInterval(() => this.poll(), 120);
  }
  syncDisplays() {
    if (!this.enabled) return;
    const displays = this.screen.getAllDisplays();
    const ids = new Set(displays.map(d => String(d.id)));
    for (const [id, r] of this.records) if (!ids.has(id)) {
      this.cancelTimers(r); r.notch.destroy(); r.card.destroy(); this.records.delete(id);
    }
    for (const display of displays) {
      const id = String(display.id);
      let r = this.records.get(id);
      if (!r) {
        const saved = this.preferences()[id] || {};
        const pinned = saved.pinned === true;
        r = { id, display, pinned, expanded: pinned,
          position: Number.isFinite(saved.verticalPosition) ? clamp(saved.verticalPosition, 0, 1) : .5,
          cardVisible: pinned, suppressed: false, suppressToggleUntil: 0, drag: null };
        const options = { frame: false, transparent: true, backgroundColor: '#00000000', resizable: false,
          alwaysOnTop: true, skipTaskbar: true, show: false, hasShadow: false, focusable: false };
        const width = this.windowsHost ? METRICS.windowsHostWidth : METRICS.width;
        r.notch = this.createWindow({ ...options, width, height: METRICS.height }, 'widget.html');
        r.card = this.createWindow({ ...options, width: METRICS.cardWidth, height: cardHeight(this.model.count, this.model.loaded) }, 'widget.html');
        this.records.set(id, r);
        for (const win of [r.notch, r.card]) {
          win.setAlwaysOnTop(true, 'pop-up-menu');
          win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
          win.webContents.on('context-menu', () => this.contextMenu(win));
        }
        const alive = () => this.enabled && this.records.get(id) === r && !r.notch.isDestroyed() && !r.card.isDestroyed();
        r.notch.once('ready-to-show', () => { if (alive()) { this.position(r); r.notch.showInactive(); this.changed(); } });
        r.card.once('ready-to-show', () => { if (alive() && r.cardVisible) r.card.showInactive(); });
      }
      r.display = display;
      if (r.pinned) { r.expanded = true; r.cardVisible = true; }
      this.position(r); r.notch.showInactive();
      if (r.cardVisible) r.card.showInactive();
    }
    this.changed();
  }
  updateTasks(count, loaded) {
    if (this.model.count === count && this.model.loaded === loaded) return;
    this.model = { count, loaded };
    for (const r of this.records.values()) this.position(r);
  }
  position(r) {
    const area = r.display.workArea;
    const bounds = r.display.bounds;
    const { height } = METRICS;
    const width = r.expanded ? METRICS.width : METRICS.restingWidth;
    const right = area.x + area.width;
    const center = clamp(r.drag?.center ?? bounds.y + r.position * bounds.height, area.y + height / 2, area.y + area.height - height / 2);
    const notch = { x: right - width, y: Math.round(center - height / 2), width, height };
    r.notchRegion = notch;
    if (this.windowsHost) {
      // Windows can widen a small native window onto the neighbouring monitor.
      // Clip the transparent margin so it never blocks clicks in other apps.
      const hostWidth = METRICS.windowsHostWidth;
      r.notch.setBounds({ ...notch, x: right - hostWidth, width: hostWidth });
      if (r.shapeScale !== r.display.scaleFactor || r.shapeWidth !== width) {
        r.notch.setShape?.([{ x: hostWidth - width, y: 0, width, height }]);
        r.shapeScale = r.display.scaleFactor;
        r.shapeWidth = width;
      }
    } else {
      r.notch.setBounds(notch);
    }
    const cardH = cardHeight(this.model.count, this.model.loaded);
    r.card.setBounds({ x: right - METRICS.width - METRICS.gap - METRICS.cardWidth,
      y: Math.round(clamp(center - cardH / 2, area.y + 6,
        Math.max(area.y + 6, area.y + area.height - cardH - 6))),
      width: METRICS.cardWidth, height: cardH });
  }
  over(r) {
    const cursor = this.screen.getCursorScreenPoint();
    if (this.windowsHost) {
      const area = r.display.bounds;
      if (cursor.x < area.x || cursor.x >= area.x + area.width ||
          cursor.y < area.y || cursor.y >= area.y + area.height) return false;
    }
    const notch = this.windowsHost ? r.notchRegion : r.notch.getBounds();
    if (!r.expanded) return cursor.x >= notch.x && cursor.x < notch.x + notch.width &&
      cursor.y >= notch.y && cursor.y < notch.y + notch.height;
    // Treat the gap as a hover bridge, without putting a native window over it.
    return contains(notch, cursor, 2) || (r.cardVisible && contains({
      ...r.card.getBounds(), width: METRICS.cardWidth + METRICS.gap
    }, cursor, 2));
  }
  cancelTimers(r) {
    this.clock.clearTimeout(r.foldTimer); this.clock.clearTimeout(r.dismissTimer);
    r.foldTimer = null; r.dismissTimer = null;
  }
  poll() {
    if (!this.enabled) return;
    let dirty = false;
    for (const r of this.records.values()) {
      if (r.drag) continue;
      const over = this.over(r);
      if (r.suppressed) { if (!over) r.suppressed = false; else continue; }
      if (over) {
        this.cancelTimers(r);
        if (!r.expanded) { r.expanded = true; this.position(r); dirty = true; }
        if (!r.cardVisible) { r.cardVisible = true; r.card.showInactive(); dirty = true; }
      } else {
        if (r.cardVisible && !r.pinned && !r.dismissTimer) r.dismissTimer = this.clock.setTimeout(() => {
          r.dismissTimer = null;
          if (!this.enabled || this.over(r) || r.drag || r.pinned) return;
          r.cardVisible = false; r.card.hide(); this.changed();
        }, 240);
        if (r.expanded && !r.pinned && !r.foldTimer) r.foldTimer = this.clock.setTimeout(() => {
          r.foldTimer = null;
          if (!this.enabled || this.over(r) || r.drag || r.pinned) return;
          this.collapse(r, false);
        }, 420);
      }
    }
    if (dirty) this.changed();
  }
  persist(r) {
    try { this.save(r.id, { verticalPosition: r.position, pinned: r.pinned }); }
    catch { this.onError(new Error('Не удалось сохранить положение панели.')); }
  }
  reveal() {
    if (!this.enabled) this.setEnabled(true);
    for (const r of this.records.values()) {
      this.cancelTimers(r); r.pinned = true; r.expanded = true; r.cardVisible = true;
      r.suppressed = false; this.position(r); r.notch.showInactive(); r.card.showInactive(); this.persist(r);
    }
    this.changed();
  }
  collapse(r, unpin = true) {
    this.cancelTimers(r);
    if (unpin) { r.pinned = false; r.suppressed = true; this.persist(r); }
    r.expanded = false; r.cardVisible = false; r.card.hide(); this.position(r); this.changed();
  }
  action(sender, name, payload) {
    const r = this.recordFor(sender);
    if (!r || !this.enabled) throw new Error('Боковая панель недоступна.');
    if (name === 'collapseWidget') { this.collapse(r); return; }
    if (name === 'toggleWidgetPinned') {
      if (this.clock.now() < r.suppressToggleUntil) return;
      if (r.pinned && sender === r.notch.webContents) {
        this.collapse(r);
        return;
      }
      // Unpinning from the card keeps it under the pointer until hover ends.
      this.cancelTimers(r);
      r.suppressed = false;
      r.pinned = !r.pinned;
      r.expanded = true;
      r.cardVisible = true;
      this.position(r);
      r.card.showInactive();
      this.persist(r);
      this.changed();
      return;
    }
    if (name !== 'widgetDrag' || r.notch.webContents !== sender || !['start', 'move', 'end'].includes(payload.phase) ||
        !Number.isFinite(payload.deltaY) || Math.abs(payload.deltaY) > 100000) throw new Error('Некорректное действие панели.');
    if (payload.phase === 'start') {
      const bounds = r.notch.getBounds();
      r.drag = { start: bounds.y + bounds.height / 2, center: bounds.y + bounds.height / 2 };
      this.cancelTimers(r); r.expanded = true; r.cardVisible = false; r.card.hide();
    }
    if (!r.drag) return;
    const area = r.display.workArea;
    r.drag.center = clamp(r.drag.start + payload.deltaY, area.y + METRICS.height / 2, area.y + area.height - METRICS.height / 2);
    r.suppressToggleUntil = this.clock.now() + 350;
    this.position(r);
    if (payload.phase === 'end') {
      r.position = (r.drag.center - r.display.bounds.y) / r.display.bounds.height; r.drag = null;
      r.expanded = true; r.suppressed = false;
      r.cardVisible = true; this.position(r); r.card.showInactive(); this.persist(r);
    }
    this.changed();
  }
  dispose() {
    this.setEnabled(false);
    for (const r of this.records.values()) { r.notch.destroy(); r.card.destroy(); }
    this.records.clear();
  }
}
module.exports = { NotchController, METRICS, cardHeight };
