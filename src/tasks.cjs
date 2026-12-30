'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

// An indexed turn can remain inProgress after its writer exits. On Windows,
// the live writer holds a byte-range lock; stale lock files stay readable.
const TAIL_BYTES = 1024 * 1024;
const INCREMENT_BYTES = 2 * TAIL_BYTES;
const RECENT_MS = 30 * 60 * 1000;
const END_EVENTS = new Set(['task_complete', 'turn_aborted', 'task_failed', 'turn_failed']);
const THREAD_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const unavailable = () => Object.assign(new Error('Не удалось прочитать активные задачи Codex.'), { code: 'TASKS_UNAVAILABLE' });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function parentId(source) {
  if (typeof source !== 'string' || !source.trimStart().startsWith('{')) return null;
  try {
    const parent = JSON.parse(source)?.subagent?.thread_spawn?.parent_thread_id;
    return typeof parent === 'string' && parent ? parent : null;
  } catch { return null; }
}

function eventState(line, current) {
  let record;
  try { record = JSON.parse(line); } catch { return current; }
  if (!object(record)) return current;
  if (record.type === 'turn_context' && object(record.payload)) return true;
  if (record.type !== 'event_msg' || !object(record.payload)) return current;
  if (record.payload.type === 'task_started') return true;
  if (END_EVENTS.has(record.payload.type)) return false;
  return current;
}

class TasksCatalog {
  constructor({ codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), fs: io = fs,
    now = Date.now, limit = 24, DatabaseSync, platform = process.platform } = {}) {
    this.home = path.resolve(codexHome);
    this.fs = io;
    this.now = now;
    this.limit = Math.max(1, Math.min(50, Number.isInteger(limit) ? limit : 24));
    this.Database = DatabaseSync || require('node:sqlite').DatabaseSync;
    this.platform = platform;
    this.activity = new Map();
    this.pending = null;
  }

  read() {
    if (!this.pending) this.pending = this.readSnapshot().catch(() => { throw unavailable(); }).finally(() => { this.pending = null; });
    return this.pending;
  }

  async readSnapshot() {
    const statePath = path.join(this.home, 'state_5.sqlite');
    const historyPath = path.join(this.home, 'thread_history_1.sqlite');
    for (const file of [statePath, historyPath]) {
      if (!(await this.fs.stat(file)).isFile()) throw unavailable();
    }
    const { indexed, legacy, rows } = this.query(statePath, historyPath);
    const active = new Map();
    const add = row => {
      const visited = new Set();
      let root = row;
      while (root) {
        if (visited.has(root.id) || visited.size >= 32 || root.archived !== 0) return;
        visited.add(root.id);
        const parent = parentId(root.source);
        if (!parent) break;
        root = rows.get(parent);
      }
      if (!root || root.source !== 'vscode' || root.archived !== 0) return;
      const title = (root.name?.trim() || root.title?.trim() || '').replace(/[\r\n\t]+/g, ' ').slice(0, 500);
      if (!title) return;
      const updatedAt = Math.max(Number(root.updatedAt) || 0, Number(row.updatedAt) || 0);
      const previous = active.get(root.id);
      if (!previous || previous.updatedAt < updatedAt) active.set(root.id, { id: root.id, title, updatedAt });
    };
    const writerLocks = indexed.length ? await this.writerLocks() : null;
    for (const row of indexed) {
      if (writerLocks && THREAD_ID.test(row.id)) {
        if (writerLocks.files.has(`${row.id}.lock`) && await this.hasLiveWriter(writerLocks.directory, row.id)) add(row);
      } else if (this.now() - Number(row.updatedAt) < RECENT_MS) {
        // Older releases and other platforms may have no Windows writer locks.
        add(row);
      }
    }
    for (const row of legacy) {
      const cached = this.activity.get(row.rollout_path);
      if (this.now() - Number(row.updatedAt) >= RECENT_MS && cached?.active !== true) continue;
      if (await this.isLegacyActive(row.rollout_path)) add(row);
    }
    // Only recent legacy candidates remain cached; titles are never cached/logged.
    const paths = new Set(legacy.map(row => row.rollout_path));
    for (const key of this.activity.keys()) if (!paths.has(key)) this.activity.delete(key);
    return [...active.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).slice(0, this.limit);
  }

  async writerLocks() {
    if (this.platform !== 'win32') return null;
    const directory = path.join(this.home, 'thread-writer-locks');
    try {
      if (!(await this.fs.lstat(directory)).isDirectory()) return null;
      const entries = await this.fs.readdir(directory, { withFileTypes: true });
      return { directory, files: new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name)) };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async hasLiveWriter(directory, id) {
    let handle;
    try {
      handle = await this.fs.open(path.join(directory, `${id}.lock`), 'r');
      await handle.read(Buffer.alloc(1), 0, 1, 0);
      return false;
    } catch (error) {
      if (error.code === 'EBUSY') return true;
      if (error.code === 'ENOENT') return false;
      throw error;
    } finally { await handle?.close(); }
  }

  query(statePath, historyPath) {
    let state, history;
    try {
      state = new this.Database(statePath, { readOnly: true });
      history = new this.Database(historyPath, { readOnly: true });
      for (const db of [state, history]) {
        db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=200; PRAGMA temp_store=MEMORY;');
      }
      const columns = new Set(state.prepare('PRAGMA table_info(threads)').all().map(row => row.name));
      const turns = new Set(history.prepare('PRAGMA table_info(thread_turns)').all().map(row => row.name));
      if (!['id', 'title', 'source', 'archived', 'history_mode', 'rollout_path'].every(name => columns.has(name)) ||
        !['thread_id', 'status', 'rollout_ordinal'].every(name => turns.has(name)) ||
        (!columns.has('updated_at_ms') && !columns.has('updated_at'))) throw unavailable();
      const timestamp = columns.has('updated_at_ms')
        ? (columns.has('updated_at') ? 'COALESCE(updated_at_ms, updated_at * 1000)' : 'updated_at_ms') : 'updated_at * 1000';
      const fields = `id,title,${columns.has('name') ? 'name' : 'NULL AS name'},source,archived,history_mode,rollout_path,${timestamp} AS updatedAt`;
      const get = state.prepare(`SELECT ${fields} FROM threads WHERE id = ?`);
      const rows = new Map();
      const readRow = id => {
        if (!rows.has(id)) rows.set(id, get.get(id) || null);
        return rows.get(id);
      };
      const loadParents = row => {
        const seen = new Set();
        while (row && seen.size < 32 && !seen.has(row.id)) {
          seen.add(row.id);
          const parent = parentId(row.source);
          if (!parent) break;
          row = readRow(parent);
        }
      };
      const latest = history.prepare(`
        SELECT DISTINCT t.thread_id FROM thread_turns t
        JOIN (SELECT thread_id,MAX(rollout_ordinal) AS ordinal FROM thread_turns GROUP BY thread_id) last
          ON last.thread_id=t.thread_id AND last.ordinal=t.rollout_ordinal
        WHERE t.status='inProgress' LIMIT 1001`).all();
      if (latest.length > 1000) throw unavailable();
      const indexed = latest.map(item => readRow(item.thread_id)).filter(row => row && row.archived === 0 && row.history_mode !== 'legacy');
      const legacy = state.prepare(`SELECT ${fields} FROM threads
        WHERE archived=0 AND history_mode='legacy' ORDER BY ${timestamp} DESC LIMIT 40`).all();
      for (const row of legacy) rows.set(row.id, row);
      for (const row of [...indexed, ...legacy]) loadParents(row);
      return { indexed, legacy, rows };
    } finally {
      try { history?.close(); } finally { state?.close(); }
    }
  }

  async isLegacyActive(file) {
    if (typeof file !== 'string' || path.extname(file).toLowerCase() !== '.jsonl') return false;
    const relative = path.relative(this.home, path.resolve(file));
    if (!['sessions', 'archived_sessions'].includes(relative.split(path.sep)[0])) return false;
    let realFile, realHome, info;
    try {
      [realFile, realHome] = await Promise.all([this.fs.realpath(file), this.fs.realpath(this.home)]);
      const realRelative = path.relative(realHome, realFile);
      if (!['sessions', 'archived_sessions'].includes(realRelative.split(path.sep)[0]) || path.extname(realFile).toLowerCase() !== '.jsonl') return false;
      info = await this.fs.stat(realFile);
    } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    if (!info.isFile()) return false;
    const previous = this.activity.get(file);
    if (previous?.size === info.size && previous.mtimeMs === info.mtimeMs) return previous.active === true && this.now() - info.mtimeMs < RECENT_MS;
    const append = previous && info.size > previous.size && info.size - previous.size <= INCREMENT_BYTES;
    const start = append ? previous.size : Math.max(0, info.size - TAIL_BYTES);
    const handle = await this.fs.open(realFile, 'r');
    let chunk;
    try {
      const buffer = Buffer.alloc(info.size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      chunk = buffer.subarray(0, bytesRead);
      if (bytesRead !== buffer.length) throw unavailable();
    } finally { await handle.close(); }
    if (append) chunk = Buffer.concat([previous.remainder, chunk]);
    else if (start > 0) {
      const newline = chunk.indexOf(10);
      chunk = newline < 0 ? Buffer.alloc(0) : chunk.subarray(newline + 1);
    }
    let active = append ? previous.active : null;
    const lastNewline = chunk.lastIndexOf(10);
    let remainder = chunk;
    if (lastNewline >= 0) {
      for (const line of chunk.subarray(0, lastNewline).toString('utf8').split('\n')) active = eventState(line, active);
      remainder = chunk.subarray(lastNewline + 1);
    }
    // A gigantic incomplete JSON record must not grow memory on each 2s poll.
    if (remainder.length > TAIL_BYTES) { remainder = Buffer.alloc(0); active = null; }
    this.activity.set(file, { size: info.size, mtimeMs: info.mtimeMs, active, remainder });
    return active === true && this.now() - info.mtimeMs < RECENT_MS;
  }
}

module.exports = { TasksCatalog };
