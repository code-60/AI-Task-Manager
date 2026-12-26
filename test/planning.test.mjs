import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dailyBackup, verifyBackup } from '../server/backup.mjs';
import { openStore } from '../server/store.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'task-planning-'));
  mkdirSync(join(root, 'attachments'));
  const db = join(root, 'tasks.sqlite');
  const store = openStore(db);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const heavyLock = join(root, 'heavy.lock');
  const fields = { name: 'Demo', color: 'clay', description: '', heavyLock };
  const { id } = store.createProject(fields);
  const other = store.createProject({ ...fields, name: 'Another' }).id;
  const act = (change) => store.planning.act(id, change);
  const read = () => store.planning.read(id);
  return { root, db, store, id, other, act, read, heavyLock };
}

test('Ideas keep their source, version and completion links after archiving and reopening', (t) => {
  const { db, store, id, other, act, read } = fixture(t);
  const result = act({ action: 'createIdea', title: 'Example', description: 'Details' });
  const idea = result.ideas[0];
  const edit = { action: 'editIdea', id: idea.id, version: idea.version };
  assert.throws(() => act({ ...edit, status: 'rejected', reason: ' ' }), { status: 400 });
  assert.throws(() => store.planning.act(other, { ...edit, status: 'deferred' }), { status: 404 });
  const changed = act({ ...edit, status: 'deferred' }).ideas[0];
  assert.throws(() => act({ ...edit, title: 'Old' }), { status: 409 });
  const convert = { action: 'createTask', id: idea.id, version: changed.version };
  const { createdTaskId } = act(convert);
  assert.throws(() => act(convert), { status: 409 });
  const task = store.taskDetails(createdTaskId);
  assert.deepEqual({ ...task.idea }, { id: idea.id, title: idea.title });
  assert.equal(task.description, idea.description);
  assert.equal(task.agentRun, null);
  const { columns } = store.board(id);
  assert.equal(task.columnId, columns.find((c) => c.isPlanning).id);
  store.moveTask(task.id, columns.find((c) => c.done).id, null);
  store.setTaskArchived(task.id, true);
  act({ ...convert, version: read().ideas[0].version, title: 'Part two' });
  const reopened = openStore(db);
  try {
    const tasks = reopened.planning.read(id).ideas[0].tasks;
    assert.deepEqual(tasks.map((x) => [x.done, x.archived]), [[true, true], [false, false]]);
    assert.equal(tasks[0].number, task.number);
    assert.equal(tasks[1].title, 'Part two');
  } finally {
    reopened.close();
  }
  store.removeProject(id);
  assert.equal(store.planning.read(other).ideas.length, 0);
});

test('Resource queue promotes the next session atomically, isolates boards and never writes heavy.lock', (t) => {
  const { heavyLock, read, act, other, store, root } = fixture(t);
  const joinQueue = (session) => act({ action: 'join', resource: 'windows', session, reason: 'Compile' }).queue;
  const leave = (id) => act({ action: 'leave', id }).queue;
  assert.equal(read().heavy.state, 'free');
  assert.throws(() => act({ action: 'join', resource: 'heavy', session: 'A', reason: 'Build' }), { status: 400 });
  mkdirSync(heavyLock);
  const owner = join(heavyLock, 'owner');
  writeFileSync(owner, 'A');
  assert.equal(read().heavy.state, 'held');
  assert.equal(read().heavy.session, 'A');
  const [first] = joinQueue('A');
  assert.ok(first.acquiredAt);
  assert.throws(() => joinQueue('A'), { status: 409 });
  const [, second] = joinQueue('B');
  assert.equal(second.acquiredAt, null);
  const [, , third] = joinQueue('C');
  assert.throws(() => store.planning.act(other, { action: 'leave', id: first.id }), { status: 404 });
  assert.equal(store.planning.read(other).queue.length, 0);
  assert.equal(leave(third.id)[0].acquiredAt, first.acquiredAt);
  const [holder] = leave(first.id);
  assert.equal(holder.id, second.id);
  assert.ok(holder.acquiredAt >= second.createdAt);
  assert.equal(leave(second.id).length, 0);
  assert.equal(readFileSync(owner, 'utf8'), 'A');
  assert.deepEqual(readdirSync(heavyLock), ['owner']);
  rmSync(owner);
  symlinkSync(join(root, 'tasks.sqlite'), owner);
  assert.equal(read().heavy.session, undefined);
});

test('Daily backup restores the WAL snapshot, private files and notes, detects damage and preserves earlier backups', async (t) => {
  const { store, id, root } = fixture(t);
  const column = store.board(id).columns.find((item) => item.isPlanning);
  function attachment(text) {
    const storedName = randomUUID();
    writeFileSync(join(root, 'attachments', storedName), text);
    return {
      id: randomUUID(), filename: 'example.txt', storedName, size: Buffer.byteLength(text), mime: 'text/plain',
      sha256: createHash('sha256').update(text).digest('hex'), private: true,
    };
  }
  const file = attachment('file');
  const note = attachment('note');
  const task = store.createTask(column.id, { title: 'Original' }, [file]);
  store.saveNote(id, randomUUID(), {
    title: 'Example', content: '{}', excerpt: '', referencedFiles: new Set([note.id]),
  }, [note], true);
  const day = new Date(2026, 0, 15);
  const tomorrow = new Date(2026, 0, 16);
  const snapshots = join(root, 'backups');
  const path = join(snapshots, '2026-01-15');
  assert.equal((await dailyBackup(root, day)).files, 2);
  store.editTask(task.id, { title: 'Changed' }, []);
  await dailyBackup(root, day);
  const restored = new DatabaseSync(join(path, 'tasks.sqlite'), { readOnly: true });
  try {
    assert.equal(restored.prepare('SELECT title FROM tasks WHERE id = ?').get(task.id).title, 'Original');
    assert.equal(restored.prepare('SELECT id FROM notes WHERE projectId = ?').all(id).length, 1);
  } finally {
    restored.close();
  }
  writeFileSync(join(root, 'attachments', file.storedName), 'lost');
  await assert.rejects(dailyBackup(root, tomorrow), /сумма/);
  assert.deepEqual(readdirSync(snapshots), ['2026-01-15']);
  writeFileSync(join(root, 'attachments', file.storedName), 'file');
  await dailyBackup(root, tomorrow);
  const newPath = join(snapshots, '2026-01-16');
  writeFileSync(join(newPath, 'attachments', note.storedName), 'oops');
  await assert.rejects(verifyBackup(newPath), /сумма/);
  assert.equal(readFileSync(join(path, 'attachments', note.storedName), 'utf8'), 'note');
});

test('auto archive is opt-in, leaves waiting cards alone and resets age on restore', (t) => {
  const {store,id} = fixture(t);
  const done = store.board(id).columns.find((item) => item.done);
  const task = store.createTask(done.id,{title:'Ready'});
  const waiting = store.createTask(done.id,{title:'Blocked',state:'waiting',wait:{type:'owner'}});
  const future = Date.now()+10*86400000;
  assert.equal(store.autoArchive(future),0);
  store.editProject(id,{...store.project(id),autoArchiveDays:7});
  assert.equal(store.autoArchive(future),1);
  assert.equal(store.archivedTasks(id)[0].id,task.id);
  assert.equal(store.taskDetails(waiting.id).archivedAt,null);
  store.setTaskArchived(task.id,false);
  assert.equal(store.autoArchive(),0);
  assert.equal(store.taskDetails(task.id).archivedAt,null);
});

test('project pause, assignment, wait state and start date are respected for session claims', (t) => {
  const {store,id,root} = fixture(t);
  const settings = {...store.project(id),codeDirectory:root};
  const todo = store.board(id).columns.find((item) => item.name === 'К выполнению');
  store.editProject(id,{...settings,pausedUntil:'2999-01-01'});
  const task = store.createTask(todo.id,{title:'Later',priority:'urgent'});
  assert.equal(store.claimMcpTask(id),null);
  store.editProject(id,{...settings,pausedUntil:null});
  store.editTask(task.id,{notBefore:'2999-01-01'});
  assert.equal(store.claimMcpTask(id),null);
  store.editTask(task.id,{notBefore:null,assignee:'One'});
  assert.equal(store.claimMcpTask(id,undefined,'Two'),null);
  assert.throws(() => store.claimMcpTask(id,task.id,'Two'),{status:409});
  assert.throws(() => store.claimMcpTask(id,task.id),{status:409});
  const claimed = store.claimMcpTask(id,undefined,'One');
  assert.equal(claimed.task.state,'doing');
  assert.equal(claimed.task.priority,'urgent');
  store.editTask(task.id,{state:'waiting',wait:{type:'person',target:'QA'}});
  const current = store.finishMcpTask(id,task.id,claimed.claimId,'release','Blocked');
  assert.equal(current.wait.target,'QA');
});

test('direct claims and old MCP clients cannot clear a pending wait', (t) => {
  const {store,id,root,db} = fixture(t);
  store.editProject(id,{...store.project(id),codeDirectory:root});
  const columns = store.board(id).columns;
  const todo = columns.find((item) => item.name === 'К выполнению');
  const blocker = store.createTask(columns[0].id,{title:'First'});
  const task = store.createTask(todo.id,{title:'Later',assignee:'Blue'});
  const legacy = new DatabaseSync(db);
  t.after(() => legacy.close());
  for (const wait of [{type:'date',target:'2999-01-01'},{type:'task',target:blocker.number},
    {type:'release',target:blocker.number},{type:'person',target:'QA'},{type:'owner'},null]) {
    const before = store.editTask(task.id,{state:'waiting',wait});
    assert.equal(before.ready,false);
    assert.equal(store.claimMcpTask(id,undefined,'Blue'),null);
    assert.throws(() => store.claimMcpTask(id,task.id,'Blue'),{status:409});
    assert.throws(() => legacy.prepare(`
      INSERT INTO agent_runs (id, taskId, provider, codeDirectory, state, createdAt, session)
      VALUES (?, ?, 'mcp', ?, 'running', ?, ?)`).run(randomUUID(),task.id,root,Date.now(),'Blue'), /ожидания/);
    assert.deepEqual(store.taskDetails(task.id),before);
  }
  const claim = () => store.claimMcpTask(id,task.id,'Blue');
  store.editTask(task.id,{wait:{type:'task',target:blocker.number}});
  store.moveTask(blocker.id,columns.find((item) => item.done).id,null);
  assert.equal(store.taskDetails(task.id).ready,true);
  const first = claim();
  assert.equal(first.task.state,'doing');
  assert.equal(first.task.wait,null);
  store.finishMcpTask(id,task.id,first.claimId,'release','Returned');
  store.editTask(task.id,{state:'waiting',wait:{type:'date',target:'2000-01-01'},notBefore:'2999-01-01'});
  assert.throws(claim,{status:409});
  store.editTask(task.id,{notBefore:null});
  assert.equal(claim().task.state,'doing');
});

test('the background worker skips unresolved dependencies without blocking the rest of the queue', (t) => {
  const {store,id,root} = fixture(t);
  store.editProject(id,{...store.project(id),codeDirectory:root,agent:{provider:'codex'}});
  const columns = store.board(id).columns;
  const todo = columns.find((item) => item.name === 'К выполнению');
  const first = store.createTask(columns[0].id,{title:'First'});
  const later = store.createTask(todo.id,{title:'Later',state:'waiting',wait:{type:'task',target:first.number}});
  const next = store.createTask(todo.id,{title:'Independent'});
  assert.equal(store.claimAgentRun().taskId,next.id);
  assert.equal(store.claimAgentRun(),undefined);
  assert.equal(store.taskDetails(later.id).wait.target,first.number);
  store.moveTask(first.id,columns.find((item) => item.done).id,null);
  assert.equal(store.claimAgentRun().taskId,later.id);
});

test('claim recovery requires the active MCP session and its current assignment on this board', (t) => {
  const {store,id,root,other} = fixture(t);
  for (const projectId of [id,other]) store.editProject(projectId,{...store.project(projectId),codeDirectory:root});
  const todo = store.board(id).columns.find((item) => item.name === 'К выполнению');
  const task = store.createTask(todo.id,{title:'Recover'});
  const {claimId} = store.claimMcpTask(id,task.id,'Blue');
  const recover = (name) => store.recoverMcpClaim(id,task.id,name);
  assert.deepEqual(recover('Blue'),{claimId});
  assert.throws(() => store.recoverMcpClaim(other,task.id,'Blue'),{status:409});
  store.editTask(task.id,{assignee:'Red'});
  assert.throws(() => recover('Red'),{status:409});
  assert.throws(() => recover('Blue'),{status:409});
  store.editTask(task.id,{assignee:'Blue'});
  store.finishMcpTask(id,task.id,claimId,'review','Complete');
  assert.throws(() => recover('Blue'),{status:409});
});

test('legacy readers see only shared files and cannot claim another session’s card', (t) => {
  const {store,db,id,root} = fixture(t);
  const todo = store.board(id).columns.find((item) => item.name === 'К выполнению');
  const file = {filename:'test',size:1,mime:'text/plain',storedName:randomUUID()};
  const task = store.createTask(todo.id,{title:'Reserved',assignee:'One'},[{...file,private:true},file]);
  const legacy = new DatabaseSync(db);
  try {
    const files = legacy.prepare('SELECT * FROM attachments WHERE taskId=? ORDER BY rowid').all(task.id);
    assert.equal(files.length,1);
    assert.equal(files[0].id,task.attachments[1].id);
    assert.throws(() => legacy.prepare(`
      INSERT INTO agent_runs (id, taskId, provider, codeDirectory, state, createdAt)
      VALUES (?, ?, 'mcp', ?, 'running', ?)`).run(randomUUID(),task.id,root,Date.now()), /Переподключите/);
    assert.throws(() => legacy.prepare(`
      INSERT INTO agent_runs (id, taskId, provider, codeDirectory, state, createdAt, session)
      VALUES (?, ?, 'mcp', ?, 'running', ?, ?)`).run(randomUUID(),task.id,root,Date.now(),'Two'), /другой сессии/);
    assert.equal(store.taskDetails(task.id).agentRun,null);
    legacy.prepare('UPDATE tasks SET updatedAt=updatedAt+1 WHERE id=?').run(task.id);
    assert.equal(store.taskDetails(task.id).version,task.version+1);
    assert.throws(() => store.removeAttachment(task.attachments[0].id,{version:task.version}),{status:409});
    assert.equal(store.taskDetails(task.id).attachments.length,2);
  } finally {
    legacy.close();
  }
});

test('moving to review or a done column frees the card without losing assignment or progress', (t) => {
  const {store,id} = fixture(t);
  const [,,working,review,done] = store.board(id).columns;
  const task = store.createTask(working.id,{title:'Handoff',state:'doing',assignee:'Blue',now:'Testing'});
  const sent = store.moveTask(task.id,review.id,null);
  assert.equal(sent.state,'free');
  assert.equal(sent.assignee,'Blue');
  assert.equal(sent.now,'Testing');
  assert.ok(sent.stateSince >= task.stateSince);
  const waiting = store.editTask(task.id,{state:'waiting',wait:{type:'owner'}});
  assert.equal(store.moveTask(task.id,review.id,null).state,'waiting');
  const finished = store.moveTask(task.id,done.id,null,{version:waiting.version});
  assert.equal(finished.state,'free');
  assert.equal(finished.wait,null);
  assert.equal(finished.ownerPending,false);
});
