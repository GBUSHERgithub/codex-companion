'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

// An indexed turn can remain inProgress after its writer exits. On Windows,
// the live writer holds a byte-range lock; stale lock files stay readable.
const TAIL_BYTES = 1024 * 1024;
const INCREMENT_BYTES = 2 * TAIL_BYTES;
const RECENT_MS = 30 * 60 * 1000;
const FINISHED_MS = 60_000;
const STOP_EVENTS = new Set(['turn_aborted', 'task_aborted', 'turn_cancelled', 'task_cancelled', 'turn_failed', 'task_failed']);
const ASK_EVENTS = new Set(['exec_approval_request', 'apply_patch_approval_request', 'request_user_input', 'request_permissions', 'elicitation_request']);
const ANSWER_EVENTS = new Set(['approval_response', 'exec_approval_response', 'apply_patch_approval_response', 'request_user_input_response',
  'request_permissions_response', 'elicitation_response', 'exec_command_begin', 'exec_command_end', 'patch_apply_begin', 'patch_apply_end']);
const ASK_STATES = ['waitingOnApproval', 'waitingOnUserInput', 'waitingForApproval', 'waitingForUserInput', 'requiresApproval', 'pendingApproval'];
const ASK_ITEMS = ['requestUserInput', 'requestUserInputRequest', 'commandExecutionApproval', 'fileChangeApproval',
  'applyPatchApproval', 'execApprovalRequest', 'approvalRequest', 'requestPermissions', 'mcpServerElicitation'];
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

// Turn times are seconds in thread_turns, milliseconds on newer projections,
// and RFC 3339 in rollout envelopes. Never substitute the thread's edited time.
function stamp(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  const ms = Number.isFinite(n) ? (n < 1e11 ? n * 1000 : n) : Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
}

function recentEnd(now, end) {
  return end != null && now >= end && now - end < FINISHED_MS;
}

function waitingFlag(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) return false;
  if (ASK_STATES.includes(raw)) return true;
  try {
    const value = JSON.parse(raw);
    const flags = Array.isArray(value) ? value : value?.activeFlags;
    return Array.isArray(flags) && flags.some(flag => ASK_STATES.includes(flag));
  } catch { return false; }
}

function eventState(line, current) {
  let record;
  try { record = JSON.parse(line); } catch { return current; }
  if (!object(record) || !object(record.payload)) return current;
  const p = record.payload;
  const id = typeof p.turn_id === 'string' ? p.turn_id : null;
  if (record.type === 'turn_context') {
    if (current && id && current.id === id) return current;
    if (!id && current && current.status !== 'done' && current.status !== 'stop') return current;
    return { id, status: 'work', startedAt: stamp(p.started_at ?? record.timestamp) };
  }
  if (record.type !== 'event_msg') return current;
  if (p.type === 'task_started' || p.type === 'turn_started') {
    return { id, status: 'work', startedAt: stamp(p.started_at ?? record.timestamp) };
  }
  if (current?.id && id && id !== current.id) return current;
  if (STOP_EVENTS.has(p.type)) return { id: id || current?.id, status: 'stop' };
  if (p.type === 'task_complete' || p.type === 'turn_complete') {
    if (p.error != null || p.cancelled || p.aborted || (p.status && p.status !== 'completed') || current?.status === 'stop') {
      return { id, status: 'stop' };
    }
    return { id: id || current?.id, status: 'done', startedAt: current?.startedAt ?? null,
      completedAt: stamp(p.completed_at ?? record.timestamp) };
  }
  if (current?.status === 'stop' || current?.status === 'done') return current;
  if (ASK_EVENTS.has(p.type)) return { id: id || current?.id, status: 'ask', startedAt: current?.startedAt ?? null };
  if (current?.status === 'ask' && ANSWER_EVENTS.has(p.type)) return { ...current, status: 'work' };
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
    const now = this.now();
    const add = (row, turn) => {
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
      // A finished subagent is not evidence that the root task succeeded.
      if (turn.status === 'done' && (root.id !== row.id || !recentEnd(now, turn.completedAt))) return;
      // The first turn can start before the thread gets a title. It already
      // needs protection if the user tries to switch or stop the tunnel.
      const title = (root.name?.trim() || root.title?.trim() || 'Задача Codex').replace(/[\r\n\t]+/g, ' ').slice(0, 500);
      const item = { id: root.id, title, status: turn.status,
        updatedAt: Math.max(Number(root.updatedAt) || 0, Number(row.updatedAt) || 0),
        startedAt: turn.startedAt ?? null, completedAt: turn.completedAt ?? null };
      if (item.startedAt > (item.completedAt ?? now)) item.startedAt = null;
      const previous = active.get(root.id);
      if (previous && previous.status !== 'done') {
        if (item.status === 'done') return;
        if (previous.status === 'ask') item.status = 'ask';
        item.updatedAt = Math.max(previous.updatedAt, item.updatedAt);
        if (previous.startedAt && (!item.startedAt || previous.startedAt < item.startedAt)) item.startedAt = previous.startedAt;
      }
      active.set(root.id, item);
    };
    const writerLocks = indexed.some(row => row.turn.status !== 'done') ? await this.writerLocks() : null;
    for (const row of indexed) {
      if (row.turn.status === 'done') {
        add(row, row.turn);
      } else if (writerLocks && THREAD_ID.test(row.id)) {
        if (writerLocks.files.has(`${row.id}.lock`) && await this.hasLiveWriter(writerLocks.directory, row.id)) add(row, row.turn);
      } else if (now - Number(row.updatedAt) < RECENT_MS) {
        // Older releases and other platforms may have no Windows writer locks.
        add(row, row.turn);
      }
    }
    for (const row of legacy) {
      const cached = this.activity.get(row.rollout_path);
      if (now - Number(row.updatedAt) >= RECENT_MS && !['work', 'ask'].includes(cached?.turn?.status)) continue;
      const turn = await this.legacyTurn(row.rollout_path);
      if (turn && turn.status !== 'stop') add(row, turn);
    }
    // Only recent legacy candidates remain cached; titles are never cached/logged.
    const paths = new Set(legacy.map(row => row.rollout_path));
    for (const key of this.activity.keys()) if (!paths.has(key)) this.activity.delete(key);
    const rank = { ask: 0, work: 1, done: 2 };
    return [...active.values()].sort((a, b) => rank[a.status] - rank[b.status] ||
      (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt) || a.id.localeCompare(b.id)).slice(0, this.limit);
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
      const column = (name, fallback = 'NULL') => turns.has(name) ? 't.' + name : fallback;
      const start = column('started_at_ms', column('started_at'));
      const end = column('completed_at_ms', column('completed_at'));
      const error = column('error_json');
      const waitStates = ASK_STATES.map(s => `'${s}'`).join(',');
      const latest = history.prepare(`
        SELECT t.thread_id, ${column('turn_id')} AS turnId, t.status,
          ${start} AS start, ${end} AS end, ${column('duration_ms')} AS duration,
          ${column('active_flags', column('active_flags_json'))} AS flags
        FROM thread_turns t
        JOIN (SELECT thread_id,MAX(rollout_ordinal) AS ordinal FROM thread_turns GROUP BY thread_id) last
          ON last.thread_id=t.thread_id AND last.ordinal=t.rollout_ordinal
        WHERE t.status IN ('inProgress', ${waitStates})
           OR (t.status='completed' AND (${error} IS NULL OR ${error}='null')
               AND ${end} IS NOT NULL AND ${end} >= ?)
        LIMIT 1001`).all(Math.floor((this.now() - FINISHED_MS) / (turns.has('completed_at_ms') ? 1 : 1000)));
      if (latest.length > 1000) throw unavailable();
      const hasRequest = this.requestQuery(history);
      const indexed = [];
      for (const item of latest) {
        const completedAt = item.status === 'completed' ? stamp(item.end) : null;
        if (item.status === 'completed' && !recentEnd(this.now(), completedAt)) continue;
        const row = readRow(item.thread_id);
        if (!row || row.archived !== 0 || row.history_mode === 'legacy') continue;
        const waiting = !completedAt && (ASK_STATES.includes(item.status) || waitingFlag(item.flags) ||
          (hasRequest && item.turnId && hasRequest.get(item.thread_id, item.turnId)));
        const startedAt = stamp(item.start) ?? (completedAt && Number.isFinite(item.duration) && item.duration >= 0
          ? completedAt - item.duration : null);
        indexed.push({ ...row, turn: { status: completedAt ? 'done' : waiting ? 'ask' : 'work', startedAt, completedAt } });
      }
      const legacy = state.prepare(`SELECT ${fields} FROM threads
        WHERE archived=0 AND history_mode='legacy' ORDER BY ${timestamp} DESC LIMIT 40`).all();
      for (const row of legacy) rows.set(row.id, row);
      for (const row of [...indexed, ...legacy]) loadParents(row);
      return { indexed, legacy, rows };
    } finally {
      try { history?.close(); } finally { state?.close(); }
    }
  }

  requestQuery(history) {
    const fields = new Set(history.prepare('PRAGMA table_info(thread_items)').all().map(row => row.name));
    if (!['thread_id', 'turn_id', 'item_type', 'item_json'].every(name => fields.has(name))) return null;
    // Only inspect explicit approval/input metadata. A long-running command,
    // tool output, agent message or period of silence is not an approval request.
    const list = values => values.map(name => `'${name}'`).join(',');
    const types = [...ASK_ITEMS, 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall'];
    const waiting = list(ASK_STATES);
    return history.prepare(`
      SELECT 1 FROM thread_items
       WHERE thread_id=? AND turn_id=? AND item_type IN (${list(types)})
         ${fields.has('completed_at_ms') ? 'AND completed_at_ms IS NULL' : ''}
         AND CASE WHEN json_valid(item_json) THEN (
           json_extract(item_json, '$.status') IN (${waiting})
           OR json_extract(item_json, '$.status.type') IN (${waiting})
           OR EXISTS (SELECT 1 FROM json_each(item_json, '$.status.activeFlags') WHERE value IN (${waiting}))
           OR EXISTS (SELECT 1 FROM json_each(item_json, '$.activeFlags') WHERE value IN (${waiting}))
           OR (item_type IN (${list(ASK_ITEMS)}) AND json_extract(item_json, '$.status') IN ('pending','inProgress'))
         ) ELSE 0 END
       LIMIT 1`);
  }

  async legacyTurn(file) {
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
    if (previous?.size === info.size && previous.mtimeMs === info.mtimeMs) return this.now() - info.mtimeMs < RECENT_MS ? previous.turn : null;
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
    let turn = append ? previous.turn : null;
    const lastNewline = chunk.lastIndexOf(10);
    let remainder = chunk;
    if (lastNewline >= 0) {
      for (const line of chunk.subarray(0, lastNewline).toString('utf8').split('\n')) turn = eventState(line, turn);
      remainder = chunk.subarray(lastNewline + 1);
    }
    // A gigantic incomplete JSON record must not grow memory on each 2s poll.
    if (remainder.length > TAIL_BYTES) { remainder = Buffer.alloc(0); turn = null; }
    this.activity.set(file, { size: info.size, mtimeMs: info.mtimeMs, turn, remainder });
    return this.now() - info.mtimeMs < RECENT_MS ? turn : null;
  }
}

module.exports = { TasksCatalog };
