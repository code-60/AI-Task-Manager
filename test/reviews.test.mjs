import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStore } from '../server/store.mjs';

function fixture(context) {
  const dir = mkdtempSync(join(tmpdir(), 'task-reviews-'));
  const uploads = join(dir, 'attachments');
  mkdirSync(uploads);
  const store = openStore(join(dir, 'tasks.sqlite'));
  context.after(() => {
    store.close();
    rmSync(dir, { force: true, recursive: true });
  });
  const project = store.createProject({ name: 'Review tests', description: '', color: 'iris', reviewers: ['QA'] });
  const { columns } = store.board(project.id);
  const planning = columns.find((column) => column.isPlanning).id;
  const create = (review = {}, files = []) => store.createTask(planning, { title: 'Sample', review }, files);
  const image = () => {
    const storedName = randomUUID();
    const data = Buffer.from(storedName);
    writeFileSync(join(uploads, storedName), data);
    return {
      storedName, filename: 'test.png', size: data.length, private: true, mime: 'image/png',
      sha256: createHash('sha256').update(data).digest('hex'),
    };
  };
  return { store, project, planning, create, image, uploads };
}

test('a feature has platform children and scoped references without cycles', (context) => {
  const { create, store } = fixture(context);
  const feature = create({ kind: 'feature' });
  const platforms = ['server', 'mac', 'windows', 'iphone', 'android'];
  for (const platform of platforms) store.reviewAction(feature.id, { action: 'child', platform });
  const { children } = store.taskDetails(feature.id).review;
  assert.deepEqual(children.map((row) => row.platform), platforms);
  const child = store.taskDetails(children[0].number);
  assert.equal(child.review.parent, feature.number);
  store.editTask(child.id, { review: { stage: 'built', buildVersion: '3' } });
  assert.equal(store.taskDetails(feature.id).review.children[0].stage, 'built');
  assert.throws(() => store.editTask(feature.id, { review: { parent: child.id } }), { status: 400 });
  const second = store.createProject({ name: 'Second', color: 'iris', description: '' });
  const foreign = store.createTask(store.board(second.id).columns[0].id, { title: 'Foreign' });
  assert.throws(() => store.editTask(child.id, { review: { duplicateOf: foreign.number } }), { status: 404 });
  const linked = create({ duplicateOf: feature.id, derivedFrom: child.id.slice(0, 8) });
  assert.equal(linked.review.derivedFrom, child.number);
  assert.equal(linked.review.duplicateOf, feature.number);
});

test('direct owner answers survive task patches, cannot be impersonated by MCP and never enqueue work', (context) => {
  const { store, create } = fixture(context);
  const { id } = create();
  const asked = store.reviewAction(id, { action: 'ask', text: 'Options?', options: ['A', 'B'] }, true);
  const questionId = asked.review.questions[0].id;
  assert.equal(asked.ownerPending, true);
  const first = { action: 'answer', text: '  A \n', questionId };
  assert.throws(() => store.reviewAction(id, first, true), { status: 403 });
  assert.throws(() => store.reviewAction(id, { action: 'word', text: 'X' }, true), { status: 403 });
  const answered = store.reviewAction(id, first);
  assert.equal(answered.ownerPending, false);
  assert.equal(answered.agentRun, null);
  assert.equal(answered.columnId, asked.columnId);
  assert.equal(answered.review.questions[0].answers[0].author, null);
  assert.throws(() => store.reviewAction(id, { ...first, version: asked.version }), { status: 409 });
  store.reviewAction(id, { ...first, text: 'B' });
  const word = store.reviewAction(id, { action: 'word', text: '  One  ' }).review.words[0];
  store.reviewAction(id, { action: 'word', text: 'Two', replaces: word.id });
  const { review } = store.editTask(id, { review: { questions: [], words: [], stage: 'verified' } });
  assert.deepEqual(review.questions[0].answers.map((item) => item.text), ['  A \n', 'B']);
  assert.ok(review.questions[0].answers[0].supersededAt);
  assert.equal(review.questions[0].answers[1].supersededAt, null);
  assert.deepEqual(review.words.map((item) => item.text), ['  One  ', 'Two']);
  assert.ok(review.words[0].supersededAt);
});

test('chat answers close only open questions, preserve their source and release the last owner wait', (context) => {
  const {store,create} = fixture(context);
  const {id} = create();
  store.editTask(id,{state:'waiting',wait:{type:'owner',asked:true}});
  const one = store.reviewAction(id,{action:'ask',text:'First?'},true);
  const two = store.reviewAction(id,{action:'ask',text:'Second?'},true);
  const [first,second] = two.review.questions;
  const args = {action:'chatAnswer',questionId:first.id,author:'Blue',version:two.version,text:'  A\n B  '};
  const record = (patch) => store.reviewAction(id,{...args,...patch},true);
  assert.throws(() => record({version:one.version}),{status:409});
  assert.throws(() => record({questionId:randomUUID()}),{status:404});
  assert.throws(() => record({text:'  '}),{status:400});
  assert.throws(() => record({author:' '}),{status:400});
  assert.throws(() => record({version:undefined}),{status:400});
  const answered = record({});
  assert.equal(answered.ownerPending,true);
  assert.equal(answered.state,'waiting');
  const copy = answered.review.questions[0].answers[0];
  assert.equal(copy.text,args.text);
  assert.equal(copy.author,'Blue');
  assert.equal(copy.source,'chat');
  assert.throws(() => record({version:answered.version,text:'Changed'}),{status:409});
  const closed = record({version:answered.version,questionId:second.id});
  assert.equal(closed.ownerPending,false);
  assert.equal(closed.state,'free');
  assert.equal(closed.wait,null);
  assert.equal(closed.agentRun,null);
  assert.equal(closed.columnId,two.columnId);
  const corrected = store.reviewAction(id,{action:'answer',questionId:first.id,text:'Correction'});
  assert.ok(corrected.review.questions[0].answers[0].supersededAt);
  assert.equal(corrected.review.questions[0].answers[1].source,undefined);
  assert.throws(() => record({version:corrected.version}),{status:409});
  store.editTask(id,{state:'waiting',wait:{type:'date',target:'2999-01-01'}});
  const followup = store.reviewAction(id,{action:'ask',text:'Next?'});
  const unchanged = record({version:followup.version,questionId:followup.review.questions.at(-1).id});
  assert.deepEqual(unchanged.wait,followup.wait);
  assert.equal(unchanged.state,'waiting');
});

test('decisions require a reviewer, a reason and a precise target, with permanent history', (context) => {
  const { store, create, image } = fixture(context);
  const { id } = create();
  const accept = { action: 'accept', author: 'QA', reason: 'Checked' };
  assert.throws(() => store.reviewAction(id, accept), { status: 400 });
  const commit = 'a'.repeat(40);
  store.editTask(id, { review: { commit } });
  assert.throws(() => store.reviewAction(id, { ...accept, author: 'Other' }), { status: 403 });
  assert.throws(() => store.reviewAction(id, { ...accept, action: 'return', reason: ' ' }), { status: 400 });
  assert.throws(() => store.reviewAction(id, { ...accept, author: 'Other' }, true), { status: 403 });
  assert.throws(() => store.reviewAction(id, { action: 'install', author: 'QA', version: store.taskDetails(id).version }, true), /только для выпуска/);
  const accepted = store.reviewAction(id, accept, true);
  assert.equal(accepted.review.decisions[0].commit, commit);
  assert.equal(accepted.review.decisions[0].supersededAt, null);
  store.editTask(id, { review: { commit: 'b'.repeat(40) } });
  const restored = store.editTask(id, { review: { commit, decisions: [] } });
  assert.ok(restored.review.decisions[0].supersededAt);
  store.editTask(id, { figTask: 't-123' });
  assert.throws(() => store.reviewAction(id, accept), { status: 409 });
  const first = image();
  const other = create({}, [first]);
  assert.deepEqual(store.reviewAction(other.id, accept).review.decisions[0].hashes, [first.sha256]);
  assert.ok(store.addAttachments(other.id, [image()]).review.decisions[0].supersededAt);
  const returned = store.reviewAction(other.id, { ...accept, action: 'return' });
  assert.equal(returned.review.decisions.at(-1).result, 'returned');
});

test('only marking a release installed resolves its dependencies and keeps rollback information', (context) => {
  const { store, create } = fixture(context);
  const part = create();
  const release = create({ kind: 'release', buildVersion: '3', where: 'Test', previous: '2', rollback: 'Restore', tasks: [part.id] });
  const waiting = create();
  store.editTask(waiting.id, { state: 'waiting', wait: { type: 'release', target: release.number } });
  store.editTask(release.id, { review: { installed: true, installedAt: 1 } });
  assert.equal(store.taskDetails(waiting.id).ready, false);
  const current = store.reviewAction(release.id, { action: 'install' });
  assert.ok(current.review.installedAt);
  assert.equal(store.taskDetails(waiting.id).ready, true);
  const previous = store.reviewAction(release.id, { action: 'uninstall' }).review.installations[0];
  assert.equal(previous.rollback, 'Restore');
  assert.deepEqual(previous.tasks, [part.number]);
  assert.ok(previous.supersededAt);
  assert.equal(store.taskDetails(waiting.id).ready, false);
});

test('MCP installation respects file checks, archiving and manual removal of the mark', (context) => {
  const {store,create,image,uploads} = fixture(context);
  const file = image();
  const release = create({kind:'release'},[file]);
  const install = (version) => store.reviewAction(release.id,{action:'install',version,author:'Blue'},true);
  const marked = install(release.version);
  assert.deepEqual(marked.review.installations[0].hashes,[file.sha256]);
  assert.throws(() => store.reviewAction(release.id,{action:'uninstall',author:'Blue',version:marked.version},true),{status:403});
  const reverted = store.reviewAction(release.id,{action:'uninstall',version:marked.version});
  assert.equal(reverted.review.installed,false);
  assert.ok(reverted.review.installations[0].supersededAt);
  store.setTaskArchived(release.id,true);
  assert.throws(() => install(store.taskDetails(release.id).version),/архива/);
  store.setTaskArchived(release.id,false);
  writeFileSync(join(uploads,file.storedName),'x'.repeat(file.size));
  assert.throws(() => install(store.taskDetails(release.id).version),/оригиналы вложений/);
  assert.equal(store.taskDetails(release.id).review.installed,false);
});

test('failed checks create a planning bug with an independent restricted screenshot', (context) => {
  const { store, planning, create, image, uploads } = fixture(context);
  const source = image();
  const original = create({ buildVersion: '7' }, [source]);
  const screenshot = original.attachments[0].id;
  const check = {
    result: 'failed', text: 'Dialog', expected: 'Opens', actual: 'Closed', steps: 'Click',
    data: 'Test data', screenshot, checkedAt: 1, bug: 'forged',
  };
  assert.throws(() => store.editTask(create().id, { review: { checks: [check] } }), { status: 400 });
  const tested = store.editTask(original.id, { author: 'QA', review: { checks: [check] } });
  const result = tested.review.checks[0];
  assert.equal(result.tester, 'QA');
  assert.ok(result.checkedAt > 1);
  assert.throws(() => store.removeAttachment(screenshot), { status: 409 });
  const action = { action: 'bug', checkId: result.id };
  const updated = store.reviewAction(original.id, action);
  const bug = store.taskDetails(updated.review.checks[0].bug);
  assert.equal(bug.columnId, planning);
  assert.equal(bug.review.derivedFrom, original.number);
  assert.equal(bug.review.kind, 'bug');
  for (const text of ['Click', 'Opens', 'Closed', 'Test data', '7']) assert.ok(bug.description.includes(text));
  assert.ok(bug.attachments[0].private);
  assert.equal(store.exportTask(bug.id).attachments.length, 0);
  const copy = store.attachment(bug.attachments[0].id);
  assert.notEqual(copy.storedName, source.storedName);
  assert.deepEqual(readFileSync(join(uploads, copy.storedName)), readFileSync(join(uploads, source.storedName)));
  assert.throws(() => store.reviewAction(original.id, action), { status: 409 });
});

test('three-way check merge preserves independent additions, edits and deletions', async () => {
  const {mergeChecks} = await import('../shared/merge.ts');
  const a = {id:'1',text:'A',reason:''};
  const b = {id:'2',text:'B'};
  const c = {id:'3',text:'C'};
  const d = {id:'4',text:'D'};
  const result = mergeChecks([a,b],[{...a,text:'Updated'},c],[{...a,reason:'Passed'},b,d]);
  assert.equal(result.conflict,false);
  assert.deepEqual(result.merged,[{id:'1',text:'Updated',reason:'Passed'},d,c]);
  assert.equal(mergeChecks([a],[{...a,text:'Draft'}],[{...a,text:'Remote'}]).conflict,true);
  assert.equal(mergeChecks([a],[],[{...a,text:'Remote'}]).conflict,true);
});

test('a changed original invalidates the accepted checksum even without an upload', (context) => {
  const {store,create,image,uploads} = fixture(context);
  const file = image();
  const task = create({},[file]);
  const body = {action:'accept',author:'QA',reason:'Confirmed'};
  store.reviewAction(task.id,body);
  assert.equal(store.taskDetails(task.id).review.decisions[0].supersededAt,null);
  writeFileSync(join(uploads,file.storedName),'x'.repeat(file.size));
  assert.ok(store.taskDetails(task.id).review.decisions[0].supersededAt);
  assert.throws(() => store.reviewAction(task.id,body),{status:409});
});
