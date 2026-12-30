'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const defaults = { glass: true, autoMain: true, autoAI: true };
class MiniStore {
  constructor(folder) {
    this.file = path.join(folder, 'mini.json');
    this.values = { ...defaults };
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const key of Object.keys(defaults)) if (typeof saved[key] === 'boolean') this.values[key] = saved[key];
    } catch { /* New installation or unreadable UI preferences. Never change server profiles. */ }
  }
  set(key, value) {
    if (!Object.hasOwn(defaults, key) || typeof value !== 'boolean') throw new Error('Проверь настройку.');
    const next = { ...this.values, [key]: value };
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, this.file);
      this.values = next;
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      throw new Error('Не удалось сохранить настройки «Мини».');
    }
  }
}

// Only actions affecting Codex's selected route require a task check.
function risk(name, separate, payload = {}) {
  if (name === 'quit') return 'Выйти';
  if (name === 'connect' || name === 'connectSeparateCodex') return 'Перезапустить';
  if (name === 'enableCodexServer' && payload.enabled !== separate) return 'Сменить VPS';
  if (name === 'configureCodexServer' || (!separate && name === 'configureServer')) return 'Сменить VPS';
  if (name === (separate ? 'disconnectCodexServer' : 'disconnect') || name === 'disconnectAll') return 'Отключить';
  if (name === (separate ? 'connectCodexServer' : 'connectMain') && payload.password) return 'Переподключить';
  return null;
}
function warning(tasks) {
  const n = tasks.items.filter(item => item.status !== 'done').length;
  if (tasks.status !== 'ready') return 'Не удалось проверить активность Codex. Выполняющиеся задачи могут прерваться.';
  return n ? 'Незавершённых задач в Codex — ' + n + '. Они могут прерваться.' : null;
}
module.exports = { MiniStore, risk, warning };
