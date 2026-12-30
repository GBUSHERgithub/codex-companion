'use strict';

(() => {
  const api = window.companion;
  const byId = id => document.getElementById(id);
  const finite = Number.isFinite;
  const clamp = value => Math.max(0, Math.min(100, value));
  const percent = limit => finite(limit?.remaining) ? Math.round(clamp(limit.remaining)) + '%' : '—';
  const labels = { ask: 'Нужно подтверждение', work: 'В работе', done: 'Готово' };
  const status = task => ['ask', 'done'].includes(task?.status) ? task.status : 'work';
  const title = task => (typeof task.title === 'string' && task.title.trim()) || 'Без названия';
  const card = byId('card-panel');
  const tab = byId('widget-button');
  const pin = byId('pin-button');
  const list = byId('task-list');
  const errorBox = byId('widget-error');
  const openingTasks = new Set();
  let state, firstTask, errorTimer, tickTimer, tasksSignature;
  let pinBusy = false;
  let drag = null;
  let pressedHandle = false;
  let suppressClickUntil = 0;
  let dragQueue = Promise.resolve();

  function period(minutes) {
    if (!finite(minutes) || minutes <= 0) return 'Лимит';
    if (minutes === 10080) return 'Неделя';
    if (minutes === 1440) return 'Сутки';
    if (minutes >= 43200 && minutes <= 44640) return 'Месяц';
    if (minutes % 1440 === 0) return minutes / 1440 + ' дн.';
    if (minutes % 60 === 0) return minutes / 60 + ' ч';
    return minutes + ' мин';
  }

  function level(value, stale) {
    if (stale || !finite(value)) return '';
    return value <= 15 ? 'depleted' : value <= 30 ? 'low' : '';
  }

  function tone(element, value, stale) {
    const warning = level(value, stale);
    element.classList.toggle('low', warning === 'low');
    element.classList.toggle('depleted', warning === 'depleted');
    if (warning === 'depleted') return value <= 0 ? 'Лимит исчерпан' : 'Критически мало';
    return warning === 'low' ? 'Мало осталось' : '';
  }

  function meter(element, limit, stale) {
    const track = element.querySelector('.track');
    const value = finite(limit?.remaining) ? clamp(limit.remaining) : null;
    const label = period(limit?.windowMinutes);
    element.querySelector('.period').textContent = label;
    element.querySelector('b').textContent = percent(limit);
    element.querySelector('i').style.width = (value ?? 0) + '%';
    const warning = tone(element, value, stale);
    track.setAttribute('aria-label', label);
    if (value === null) {
      track.removeAttribute('aria-valuenow');
      track.setAttribute('aria-valuetext', 'Лимит неизвестен');
    } else {
      track.setAttribute('aria-valuenow', String(value));
      track.setAttribute('aria-valuetext', [percent(limit), warning, stale ? 'Последние данные' : ''].filter(Boolean).join(' · '));
    }
    const reset = limit?.resetsAt > 0 ? new Date(limit.resetsAt * 1000).toLocaleString('ru-RU', {
      day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'
    }) : '';
    element.title = [label, track.getAttribute('aria-valuetext'), reset ? 'Сброс ' + reset : ''].filter(Boolean).join(' · ');
  }

  function mark(element, kind) {
    if (element.dataset.state === kind) return;
    element.dataset.state = kind;
    element.replaceChildren();
    if (kind !== 'ask' && kind !== 'done') return;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    svg.setAttribute('viewBox', '0 0 24 24');
    path.setAttribute('d', kind === 'done' ? 'M4 12.5 9 17.5 20 6.5' : 'M12 5v8m0 5h.01');
    svg.append(path);
    element.append(svg);
  }

  function elapsed(start, end) {
    if (!finite(start) || start <= 0 || !finite(end) || end < start) return '—';
    const seconds = Math.floor((end - start) / 1000);
    const pad = n => String(n).padStart(2, '0');
    const hours = Math.floor(seconds / 3600);
    return (hours ? hours + ':' : '') + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60);
  }

  function tick() {
    for (const time of list.querySelectorAll('time[data-start]')) {
      time.textContent = elapsed(Number(time.dataset.start), Date.now());
    }
  }

  function row(task, stale) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'task-row';
    button.dataset.taskId = task.id;
    const kind = status(task);
    button.title = title(task) + ' · ' + labels[kind] + (stale ? ' · последние данные' : '');
    button.setAttribute('aria-label', 'Открыть задачу ' + button.title);
    const icon = document.createElement('span');
    icon.className = 'task-icon';
    icon.setAttribute('aria-hidden', 'true');
    mark(icon, kind);
    const heading = document.createElement('span');
    heading.className = 'task-title';
    heading.textContent = title(task);
    const time = document.createElement('time');
    if (kind !== 'done' && !stale && finite(task.startedAt)) time.dataset.start = task.startedAt;
    time.textContent = elapsed(task.startedAt, kind === 'done' ? task.completedAt : stale ? task.updatedAt : Date.now());
    button.append(icon, heading, time);
    button.addEventListener('click', () => openTask(task.id, button));
    return button;
  }

  function renderList(tasks, items, stale) {
    const signature = JSON.stringify([tasks.status, items.map(t => [t.id, t.title, t.status, t.startedAt, t.completedAt, stale && t.updatedAt])]);
    if (signature !== tasksSignature) {
      tasksSignature = signature;
      const offset = list.scrollTop;
      if (items.length) list.replaceChildren(...items.map(task => row(task, stale)));
      else {
        const placeholder = document.createElement('div');
        placeholder.className = 'placeholder';
        placeholder.textContent = stale ? 'Задачи недоступны' : tasks.status === 'ready' ? 'Нет активных задач' : 'Загрузка задач…';
        list.replaceChildren(placeholder);
      }
      list.scrollTop = offset;
    }
    const ticking = !card.hidden && list.querySelector('time[data-start]');
    if (ticking && !tickTimer) { tick(); tickTimer = setInterval(tick, 1000); }
    if (!ticking && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  function render(next) {
    state = next;
    document.documentElement.dataset.theme = state.settings?.theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.glass = state.mini?.glass === false ? 'off' : 'on';
    const cardRole = state.widgetRole === 'card';
    card.hidden = !cardRole || !state.widgetCardVisible;
    shell.hidden = cardRole;
    const usage = state.usage || {};
    const buckets = Array.isArray(usage.data?.buckets) ? usage.data.buckets : [];
    const valid = item => finite(item?.primary?.remaining) || finite(item?.secondary?.remaining);
    const bucket = buckets.find(item => item?.id === 'codex' && valid(item)) || buckets.find(valid);
    const primary = finite(bucket?.primary?.remaining) ? bucket.primary : bucket?.secondary;
    const secondary = primary !== bucket?.secondary && finite(bucket?.secondary?.remaining) ? bucket.secondary : null;
    const value = primary?.remaining;
    const stale = !finite(value) || ['stale', 'error'].includes(usage.status) || !(state.codexConnected ?? (state.connection === 'connected'));
    const tasks = state.tasks || {};
    const items = Array.isArray(tasks.items) ? tasks.items.filter(task => typeof task?.id === 'string' && task.id) : [];
    const tasksStale = ['stale', 'error'].includes(tasks.status);
    document.body.classList.toggle('stale', stale);
    document.body.classList.toggle('tasks-stale', tasksStale);

    if (cardRole) {
      pin.setAttribute('aria-pressed', String(!!state.widgetPinned));
      pin.title = state.widgetPinned ? 'Открепить панель' : 'Закрепить панель';
      pin.setAttribute('aria-label', pin.title);
      meter(byId('primary'), primary, stale);
      byId('secondary').hidden = !secondary;
      if (secondary) meter(byId('secondary'), secondary, stale);
      renderList(tasks, items, tasksStale);
      return;
    }

    const asking = items.find(task => status(task) === 'ask');
    const working = items.find(task => status(task) === 'work');
    const folded = !state.widgetExpanded;
    shell.classList.toggle('folded', folded);
    firstTask = asking || working || items[0];
    const kind = firstTask && !tasksStale ? status(firstTask) : '';
    const badge = byId('task-badge');
    badge.hidden = kind !== 'ask' && kind !== 'done';
    mark(badge, kind);
    document.body.classList.toggle('working', !!working && !tasksStale);
    document.body.classList.toggle('flat', !finite(value) || value <= 0 || value >= 100);
    const warning = tone(document.body, value, stale);
    // The thin handle has room for one warning. Keep the task stripe independent.
    const lowest = secondary ? Math.min(value, secondary.remaining) : value;
    shell.dataset.quota = level(lowest, stale);
    byId('widget-value').textContent = percent(primary);
    const ring = byId('widget-ring-fill');
    ring.toggleAttribute('hidden', !finite(value) || value <= 0);
    ring.style.strokeDasharray = (finite(value) ? clamp(value) : 0) + ' 100';
    tab.setAttribute('aria-expanded', String(!folded));
    const actionLabel = folded ? 'Развернуть и закрепить панель' :
      firstTask ? 'Открыть ' + title(firstTask) + ' · ' + (kind ? labels[kind] : 'Последние данные') :
      state.widgetPinned ? 'Свернуть панель' : 'Закрепить панель';
    const label = [actionLabel, finite(value) ? period(primary.windowMinutes) + ' · ' + percent(primary) : 'Лимит неизвестен',
      warning, finite(value) && stale ? 'Последние данные' : '',
      folded && secondary && level(secondary.remaining, stale) ? period(secondary.windowMinutes) + ' · ' + percent(secondary) : ''
    ].filter(Boolean).join(' · ');
    tab.setAttribute('aria-label', label);
    tab.title = errorBox.hidden ? label : errorBox.textContent;
  }

  function showActionError(message) {
    tab.title = errorBox.textContent = String(message || 'Действие не выполнено');
    errorBox.hidden = false;
    clearTimeout(errorTimer);
    errorTimer = setTimeout(() => { errorBox.hidden = true; tab.title = tab.getAttribute('aria-label'); }, 4200);
  }

  async function action(name, payload) {
    if (!api) throw new Error('Нет связи с приложением');
    const result = await api.action(name, payload);
    if (result?.ok === false) throw new Error(result.error || 'Действие не выполнено');
  }

  async function openTask(id, button) {
    if (openingTasks.has(id)) return;
    openingTasks.add(id);
    button.disabled = true;
    try { errorBox.hidden = true; await action('openTask', { id }); }
    catch (error) { showActionError(error.message); }
    finally { openingTasks.delete(id); button.disabled = false; }
  }

  async function togglePinned() {
    if (pinBusy || Date.now() < suppressClickUntil) return;
    pinBusy = true;
    try { await action('toggleWidgetPinned'); }
    catch (error) { showActionError(error.message); }
    finally { pinBusy = false; }
  }

  function queueDrag(phase, deltaY) {
    dragQueue = dragQueue.then(() => action('widgetDrag', { phase, deltaY })).catch(error => showActionError(error.message));
  }

  const shell = byId('widget-shell');
  shell.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag || state?.widgetRole === 'card') return;
    // A hover poll can expand the handle between pointerdown and click.
    pressedHandle = !state?.widgetExpanded;
    drag = { id: event.pointerId, x: event.screenX, y: event.screenY, deltaY: 0, started: false };
    // A fast move can leave the small tab before the drag threshold.
    try { tab.setPointerCapture(event.pointerId); } catch {}
  });
  document.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    const deltaY = event.screenY - drag.y;
    if (!drag.started && Math.hypot(event.screenX - drag.x, deltaY) < 4) return;
    if (!drag.started) {
      drag.started = true;
      queueDrag('start', 0);
    }
    drag.deltaY = deltaY;
    queueDrag('move', deltaY);
    event.preventDefault();
  });
  function finishDrag(event) {
    if (!drag || event.pointerId !== drag.id) return;
    if (drag.started) {
      suppressClickUntil = Date.now() + 350;
      queueDrag('end', event.type === 'pointerup' ? event.screenY - drag.y : drag.deltaY);
      event.preventDefault();
    }
    drag = null;
  }
  document.addEventListener('pointerup', finishDrag);
  document.addEventListener('pointercancel', finishDrag);
  tab.addEventListener('lostpointercapture', finishDrag);
  shell.addEventListener('click', event => {
    if (Date.now() < suppressClickUntil) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
  tab.addEventListener('click', event => {
    if (!state?.widgetExpanded || (event.detail && pressedHandle) || !firstTask) return togglePinned();
    return openTask(firstTask.id, tab);
  });
  pin.addEventListener('click', togglePinned);
  const collapse = () => action('collapseWidget').catch(error => showActionError(error.message));
  byId('collapse-button').addEventListener('click', collapse);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !state?.widgetExpanded) return;
    event.preventDefault();
    collapse();
  });
  if (api) {
    api.onState(render);
    api.getState().then(initial => { if (!state) render(initial); }).catch(error => {
      if (state) return;
      render({ widgetRole: 'notch', usage: { status: 'error' }, tasks: { status: 'error' } });
      showActionError(error.message);
    });
  }
})();
