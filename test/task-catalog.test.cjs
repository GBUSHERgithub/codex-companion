'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { TasksCatalog } = require('../src/tasks.cjs');
const epoch = Math.floor(Date.now() / 1000) * 1000;
const sec = epoch / 1000;
const root = '11111111-1111-1111-1111-111111111111';
const child = '22222222-2222-2222-2222-222222222222';
const parent = id => JSON.stringify({subagent:{thread_spawn:{ parent_thread_id:id } } });

function fixture(t, older = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-tasks-'));
  const state = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  const history = new DatabaseSync(path.join(home, 'thread_history_1.sqlite'));
  t.after(() => {
    history.close();
    state.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const sessions = path.join(home, 'sessions');
  fs.mkdirSync(sessions);
  const file = path.join(sessions, 'example.jsonl');
  state.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,source TEXT,archived INTEGER,updated_at_ms INTEGER,history_mode TEXT,rollout_path TEXT)');
  if (older) history.exec('CREATE TABLE thread_turns(thread_id TEXT,status TEXT,rollout_ordinal INTEGER)');
  else history.exec(`
    CREATE TABLE thread_turns(thread_id TEXT,turn_id TEXT,status TEXT,rollout_ordinal INTEGER,started_at INTEGER,completed_at INTEGER,error_json TEXT,duration_ms INTEGER);
    CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_type TEXT,item_json TEXT,completed_at_ms INTEGER);
  `);
  const thread = (id, source='vscode', mode='indexed', archived=0) =>
    state.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?)').run(id, 'Task '+id, 'raw', source, archived, epoch - 200, mode, file);
  const turn = (id, status, n=1, end=null, error=null, start=sec-40) =>
    history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,?,?,?)').run(id, 'turn'+n, status, n, start, end, error, end ? 29000 : null);
  const item = (id, type, payload, completed=null) =>
    history.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?)').run(id,'turn1',type,JSON.stringify(payload),completed);
  const event = (type, ts=epoch, fields={}) =>
    fs.appendFileSync(file,JSON.stringify({type:'event_msg',timestamp:new Date(ts).toISOString(),payload:{type,...fields}})+'\n');
  let now = epoch;
  const reader = new TasksCatalog({codexHome:home,now:()=>now,platform:'win32'});
  return {home,reader,state,history,thread,turn,item,event,file,advance:n=>{now+=n;}};
}

test('indexed tasks use real immutable start times, never last activity or tool text', async t => {
  const f=fixture(t);
  f.thread(root); f.turn(root,'inProgress');
  f.item(root,'commandExecution',{status:'inProgress',output:'waitingOnApproval'});
  f.item(root,'agentMessage',{status:'waitingOnApproval'});
  f.item(root,'requestUserInput',{status:'pending'},epoch-500);
  const [task]=await f.reader.read();
  assert.deepEqual(task,{id:root,title:'Task '+root,updatedAt:epoch-200,status:'work',startedAt:epoch-40000,completedAt:null});
  f.advance(4000);
  assert.deepEqual((await f.reader.read())[0],task);
  f.history.exec('DELETE FROM thread_turns');
  assert.deepEqual(await f.reader.read(),[]);
});

test('a pending child request elevates its root, a completed child never completes the parent', async t => {
  const f=fixture(t);
  f.thread(root); f.thread(child,parent(root)); f.thread('other'); f.thread('archived','vscode','indexed',1);
  f.turn('other','inProgress'); f.turn(root,'inProgress'); f.turn(child,'inProgress',1,null,null,sec-5);
  f.turn('archived','waitingOnApproval');
  f.item(child,'commandExecution',{status:'waitingOnApproval'});
  let tasks=await f.reader.read();
  assert.deepEqual(tasks.map(x=>[x.id,x.status]),[[root,'ask'],['other','work']]);
  assert.equal(tasks[0].startedAt,epoch-40000);
  f.turn(child,'completed',2,sec);
  assert.equal((await f.reader.read()).find(x=>x.id===root).status,'work');
  f.turn(root,'interrupted',2,sec);
  assert.deepEqual((await f.reader.read()).map(x=>x.id),['other']);
});

test('only explicit success is retained for one minute and expiry never resurrects a previous turn', async t => {
  const f=fixture(t);
  for(const status of ['completed','interrupted','failed','cancelled','aborted','errored','malformed','old']){
    f.thread(status); f.turn(status,'inProgress');
    f.turn(status,['errored','malformed','old'].includes(status)?'completed':status,2,
      status==='malformed'?null:status==='old'?sec-120:sec-1,status==='errored'?'{}':null);
  }
  assert.deepEqual(await f.reader.read(),[{
    id:'completed',title:'Task completed',updatedAt:epoch-200,status:'done',startedAt:epoch-40000,completedAt:epoch-1000
  }]);
  f.advance(59000);
  assert.deepEqual(await f.reader.read(),[]);
});

test('ask status and prior requests are scoped to current turns',async t=>{
  const f=fixture(t);
  f.thread(root); f.turn(root,'inProgress'); f.item(root,'requestUserInput',{status:'pending'});
  assert.equal((await f.reader.read())[0].status,'ask');
  f.turn(root,'inProgress',2);
  assert.equal((await f.reader.read())[0].status,'work');
  f.turn(root,'waitingOnUserInput',3);
  assert.equal((await f.reader.read())[0].status,'ask');
});

test('explicit active flags are recognized if exposed in the projection, malformed metadata is ignored',async t=>{
  const f=fixture(t);
  f.thread(root); f.turn(root,'inProgress');
  f.history.exec('ALTER TABLE thread_turns ADD COLUMN active_flags_json TEXT');
  f.history.prepare('UPDATE thread_turns SET active_flags_json=?').run(JSON.stringify(['waitingOnUserInput']));
  assert.equal((await f.reader.read())[0].status,'ask');
  f.history.exec('UPDATE thread_turns SET active_flags_json=NULL');
  f.history.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?)').run(root,'turn1','commandExecution','{',null);
  assert.equal((await f.reader.read())[0].status,'work');
  f.item(root,'commandExecution',{status:{type:'active',activeFlags:['waitingOnApproval']}});
  assert.equal((await f.reader.read())[0].status,'ask');
  f.history.exec('DELETE FROM thread_items');
  assert.equal((await f.reader.read())[0].status,'work');
});

test('a stale writer disappears without becoming a success; a real final turn can appear after writer exit',async t=>{
  const f=fixture(t);
  fs.mkdirSync(path.join(f.home,'thread-writer-locks'));
  f.thread(root); f.turn(root,'inProgress');
  assert.deepEqual(await f.reader.read(),[]);
  fs.writeFileSync(path.join(f.home,'thread-writer-locks',root+'.lock'),'unlocked');
  assert.deepEqual(await f.reader.read(),[]);
  f.turn(root,'completed',2,sec);
  assert.equal((await f.reader.read())[0].status,'done');
});

test('untitled tasks with a live writer stay protected even across long runs', async t => {
  const f = fixture(t);
  const directory = path.join(f.home, 'thread-writer-locks');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, root + '.lock'), '');
  f.thread(root);
  f.turn(root, 'inProgress');
  f.state.exec("UPDATE threads SET name = NULL, title = ''");
  let closed = 0;
  f.reader.fs = {
    ...fs.promises,
    async open() {
      return {
        async read() { throw Object.assign(new Error('locked'), { code: 'EBUSY' }); },
        async close() { closed++; }
      };
    }
  };
  assert.equal((await f.reader.read())[0].title, 'Задача Codex');
  f.advance(3_600_000);
  f.state.exec("UPDATE threads SET name = 'Ready'");
  const [task] = await f.reader.read();
  assert.equal(task.status, 'work');
  assert.equal(task.title, 'Ready');
  assert.equal(task.startedAt, epoch - 40_000);
  assert.equal(closed, 2);
});

test('legacy incremental events preserve ask and distinguish a later cancellation from success',async t=>{
  const f=fixture(t);
  f.thread(root,'vscode','legacy');
  f.event('task_started',epoch-15000);
  f.event('exec_approval_request',epoch-10000);
  assert.equal((await f.reader.read())[0].status,'ask');
  f.event('exec_command_begin',epoch-9000);
  assert.equal((await f.reader.read())[0].status,'work');
  f.event('task_complete',epoch-1000);
  const [task]=await f.reader.read();
  assert.equal(task.status,'done');
  assert.equal(task.startedAt,epoch-15000);
  assert.equal(task.completedAt,epoch-1000);
  f.event('task_started');
  f.event('turn_aborted');
  f.event('task_complete');
  assert.deepEqual(await f.reader.read(),[]);
  f.event('task_started'); f.event('turn_failed');
  assert.deepEqual(await f.reader.read(),[]);
});

test('legacy rows without timestamps do not use arbitrary file timestamps as task start',async t=>{
  const f=fixture(t);
  f.thread(root,'vscode','legacy');
  fs.writeFileSync(f.file,JSON.stringify({type:'event_msg',payload:{type:'task_started'}})+'\n');
  assert.equal((await f.reader.read())[0].startedAt,null);
});

test('older index schemas can still return live root tasks without turn timestamps or item table',async t=>{
  const f=fixture(t,true);
  f.thread(root); f.history.prepare('INSERT INTO thread_turns VALUES (?,?,?)').run(root,'inProgress',1);
  const [task]=await f.reader.read();
  assert.equal(task.status,'work');
  assert.equal(task.startedAt,null);
  assert.equal(task.completedAt,null);
});
