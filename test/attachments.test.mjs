import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

async function startServer(context, environment = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ai-task-attachments-'));
  const dataDirectory = join(directory, '.data');
  const server = spawn(process.execPath, ['server/index.mjs'], {
    env: { ...process.env, ...environment, AI_TASK_DATA_DIR: dataDirectory, AI_TASK_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  context.after(async () => {
    if (server.pid && server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, 'exit');
      server.kill();
      await stopped;
    }
    await rm(directory, { recursive: true, force: true });
  });

  const [log] = await Promise.race([
    once(server.stdout, 'data'),
    once(server, 'exit').then(([code]) => { throw new Error(`Server exited with code ${code}`); }),
  ]);
  const base = String(log).trim().split(' ').at(-1) + '/api';

  async function create(path, payload) {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 201);
    return response.json();
  }

  const project = await create('/projects', { name: 'Test project' });
  const { columns } = await (await fetch(base + '/projects/' + project.id)).json();
  return { base, create, project, columns, dataDirectory };
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO++Jx0AAAAASUVORK5CYII=', 'base64');

function draft(details, name) {
  const form = new FormData();
  form.append('details', JSON.stringify(details));
  form.append('files', new Blob([png], { type: 'image/png' }), name);
  return form;
}

test('serves an uploaded attachment from a hidden data directory', { timeout: 10_000 }, async (context) => {
  const { base, create, columns } = await startServer(context);
  const task = await create('/columns/' + columns[0].id + '/tasks', { title: 'Test task' });

  const upload = new FormData();
  upload.append('files', new Blob([png], { type: 'image/png' }), 'скриншот.png');
  const saved = await fetch(base + '/tasks/' + task.id + '/attachments', { method: 'POST', body: upload });
  assert.equal(saved.status, 201);
  const { attachments: [attachment] } = await saved.json();
  const url = base + '/attachments/' + attachment.id;

  const preview = await fetch(url);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);

  const download = await fetch(url + '?download=1');
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
});

test('saves task fields and new attachments together', { timeout: 10_000 }, async (context) => {
  const { base, create, project, columns, dataDirectory } = await startServer(context);
  const [first, next] = columns;

  const createUrl = base + '/columns/' + first.id + '/tasks';
  const invalid = await fetch(createUrl, { method: 'POST', body: draft({ title: '' }, 'отклонён.png') });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await readdir(join(dataDirectory, 'attachments')), []);
  const board = await (await fetch(base + '/projects/' + project.id)).json();
  assert.equal(board.columns.flatMap((column) => column.tasks).length, 0);

  const created = await fetch(createUrl, {
    method: 'POST',
    body: draft({ title: 'Task', description: 'Original text' }, 'первый.png'),
  });
  assert.equal(created.status, 201);
  const task = await created.json();
  assert.equal(task.description, 'Original text');
  assert.equal(task.attachments[0].filename, 'первый.png');

  const taskUrl = base + '/tasks/' + task.id;
  const other = await create('/projects', { name: 'Other project' });
  const otherBoard = await (await fetch(base + '/projects/' + other.id)).json();
  const rejected = await fetch(taskUrl, {
    method: 'PATCH',
    body: draft({ title: 'Rejected title', columnId: otherBoard.columns[0].id }, 'лишний.png'),
  });
  assert.equal(rejected.status, 400);
  assert.equal((await readdir(join(dataDirectory, 'attachments'))).length, 1);
  assert.deepEqual(await (await fetch(taskUrl)).json(), task);

  const edited = await fetch(taskUrl, {
    method: 'PATCH',
    body: draft({ title: 'Edited task', description: 'Edited text', columnId: next.id }, 'второй.png'),
  });
  assert.equal(edited.status, 200);
  const updated = await edited.json();
  assert.equal(updated.title, 'Edited task');
  assert.equal(updated.description, 'Edited text');
  assert.equal(updated.columnId, next.id);
  assert.deepEqual(updated.attachments.map((attachment) => attachment.filename), ['первый.png', 'второй.png']);
});

test('archives a task and restores it with its original attachment', { timeout: 10_000 }, async (context) => {
  const { base, create, project, columns } = await startServer(context);
  const done = columns.find((column) => column.done);
  const createPath = '/columns/' + done.id + '/tasks';
  const response = await fetch(base + createPath, {
    method: 'POST',
    body: draft({ title: 'Completed task', description: 'Keep this text' }, 'скриншот.png'),
  });
  assert.equal(response.status, 201);
  const task = await response.json();
  const archiveUrl = base + '/tasks/' + task.id + '/archive';
  const projectUrl = base + '/projects/' + project.id;
  const attachmentUrl = base + '/attachments/' + task.attachments[0].id;

  async function setArchived(archived) {
    const response = await fetch(archiveUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived }),
    });
    assert.equal(response.status, 204);
  }

  await setArchived(true);
  await setArchived(true);
  const board = await (await fetch(projectUrl)).json();
  assert.equal(board.columns.find((column) => column.id === done.id).tasks.length, 0);
  const [summary] = await (await fetch(base + '/projects')).json();
  assert.deepEqual([summary.total, summary.completed], [0, 0]);
  const archived = await (await fetch(projectUrl + '/archive')).json();
  assert.equal(archived.length, 1);
  assert.equal(archived[0].id, task.id);
  assert.equal(archived[0].columnName, done.name);

  const unchanged = await fetch(attachmentUrl);
  assert.equal(unchanged.status, 200);
  assert.deepEqual(Buffer.from(await unchanged.arrayBuffer()), png);
  assert.equal((await fetch(attachmentUrl, { method: 'DELETE' })).status, 409);

  const another = await create(createPath, { title: 'Current completed task' });
  await setArchived(false);
  await setArchived(false);
  assert.deepEqual(await (await fetch(projectUrl + '/archive')).json(), []);
  const restored = await (await fetch(base + '/tasks/' + task.id)).json();
  assert.equal(restored.description, 'Keep this text');
  assert.deepEqual(restored.attachments, task.attachments);
  assert.equal(restored.columnId, done.id);
  const updated = await (await fetch(projectUrl)).json();
  assert.deepEqual(updated.columns.find((column) => column.id === done.id).tasks.map(({ id }) => id), [another.id, task.id]);
});

test('removes only the selected project and all its task attachments', { timeout: 10_000 }, async (context) => {
  const { base, create, project, columns, dataDirectory } = await startServer(context);
  const other = await create('/projects', { name: 'Keep this project' });
  const otherBoard = await (await fetch(base + '/projects/' + other.id)).json();

  async function taskWithFile(columnId, title) {
    const response = await fetch(base + '/columns/' + columnId + '/tasks', {
      method: 'POST',
      body: draft({ title }, 'файл.png'),
    });
    assert.equal(response.status, 201);
    return response.json();
  }

  const active = await taskWithFile(columns[0].id, 'Active task');
  const archived = await taskWithFile(columns[1].id, 'Archived task');
  const surviving = await taskWithFile(otherBoard.columns[0].id, 'Keep this task');
  const archiveResponse = await fetch(base + '/tasks/' + archived.id + '/archive', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ archived: true }),
  });
  assert.equal(archiveResponse.status, 204);

  const projectUrl = base + '/projects/' + project.id;
  assert.equal((await fetch(projectUrl, { method: 'DELETE' })).status, 204);
  assert.equal((await fetch(projectUrl, { method: 'DELETE' })).status, 204);
  assert.equal((await fetch(projectUrl)).status, 404);
  assert.equal((await fetch(projectUrl + '/archive')).status, 404);
  assert.equal((await fetch(base + '/columns/' + columns[0].id + '/tasks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Deleted column' }),
  })).status, 404);
  for (const task of [active, archived]) {
    assert.equal((await fetch(base + '/tasks/' + task.id)).status, 404);
    assert.equal((await fetch(base + '/attachments/' + task.attachments[0].id)).status, 404);
  }

  const projects = await (await fetch(base + '/projects')).json();
  assert.deepEqual(projects.map(({ id }) => id), [other.id]);
  assert.deepEqual(await (await fetch(base + '/tasks/' + surviving.id)).json(), surviving);
  const file = await fetch(base + '/attachments/' + surviving.attachments[0].id);
  assert.equal(file.status, 200);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
  assert.equal((await readdir(join(dataDirectory, 'attachments'))).length, 1);
});

test('saves formatted notes with inline files and removes their files on edit and deletion', { timeout: 20_000 }, async (context) => {
  const { base, create, project, dataDirectory } = await startServer(context);
  const path = '/projects/' + project.id + '/notes';
  const photo = randomUUID();
  const document = randomUUID();
  const id = randomUUID();
  const paragraph = {
    type: 'paragraph',
    content: [{ type: 'text', text: 'Important detail', marks: [{ type: 'bold' }] }],
  };
  const media = (id) => ({ type: 'noteAttachment', attrs: { id } });
  const content = { type: 'doc', content: [paragraph, media(photo), media(document)] };
  const fileDir = join(dataDirectory, 'attachments');

  for (let attempt = 0; attempt < 2; attempt++) {
    const form = new FormData();
    form.append('details', JSON.stringify({ id, title: 'Project notes', content, attachmentIds: [photo, document] }));
    form.append('files', new Blob([png], { type: 'image/png' }), 'фото.png');
    form.append('files', new Blob(['<h1>Download only</h1>'], { type: 'text/html' }), 'reference.html');
    const response = await fetch(base + path, { method: 'POST', body: form });
    assert.equal(response.status, 201, await response.clone().text());
    const note = await response.json();
    assert.deepEqual(note.content, content);
    assert.deepEqual(note.attachments.map(({ id }) => id), [photo, document]);
    assert.equal((await readdir(fileDir)).length, 2);
  }
  const [listed] = await (await fetch(base + path)).json();
  assert.equal(listed.excerpt, 'Important detail');
  const photoResponse = await fetch(base + '/note-attachments/' + photo);
  assert.equal(photoResponse.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await photoResponse.arrayBuffer()), png);
  const documentResponse = await fetch(base + '/note-attachments/' + document);
  assert.match(documentResponse.headers.get('content-disposition'), /^attachment;/);
  assert.equal(documentResponse.headers.get('content-type'), 'application/octet-stream');

  const other = await create('/projects', { name: 'Another project' });
  const otherPath = '/projects/' + other.id + '/notes';
  assert.equal((await fetch(base + otherPath + '/' + id)).status, 404);
  const unauthorizedAttachment = await fetch(base + otherPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: randomUUID(), title: 'Other note', content }),
  });
  assert.equal(unauthorizedAttachment.status, 400);

  const update = await fetch(base + path + '/' + id, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Edited note', content: { type: 'doc', content: [paragraph, media(document)] } }),
  });
  assert.equal(update.status, 200);
  assert.deepEqual((await update.json()).attachments.map(({ id }) => id), [document]);
  assert.equal((await fetch(base + '/note-attachments/' + photo)).status, 404);
  assert.equal((await readdir(fileDir)).length, 1);
  assert.equal((await fetch(base + '/projects/' + project.id, { method: 'DELETE' })).status, 204);
  assert.equal((await fetch(base + path + '/' + id)).status, 404);
  assert.equal((await fetch(base + '/note-attachments/' + document)).status, 404);
  assert.deepEqual(await readdir(fileDir), []);
});

test('starts both configured agents with the project notes and media in an isolated workspace', { timeout: 30_000 }, async (context) => {
  const fixture = await mkdtemp(join(tmpdir(), 'ai-task-agent-'));
  context.after(() => rm(fixture, { recursive: true, force: true }));
  const source = join(fixture, 'project');
  await mkdir(source);
  await writeFile(join(source, 'index.txt'), 'source before the agent');
  await writeFile(join(source, '.env'), 'excluded local environment');
  const fakeAgent = join(fixture, 'fake-agent');
  await writeFile(fakeAgent, `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const input = fs.readdirSync('.').find((name) => name.startsWith('.ai-task-'));
assert.ok(input);
assert.deepEqual(fs.readFileSync('index.txt', 'utf8'), 'source before the agent');
assert.equal(fs.existsSync('.env'), false);
assert.match(fs.readFileSync(path.join(input, 'TASK.md'), 'utf8'), /Implement sample task/);
assert.match(fs.readFileSync(path.join(input, 'NOTES.md'), 'utf8'), /Project instructions for the task/);
assert.equal(fs.readdirSync(path.join(input, 'attachments')).length, 1);
assert.equal(fs.readdirSync(path.join(input, 'note-files', '1')).length, 1);
fs.writeFileSync('index.txt', 'modified in the copy');
if (args.includes('exec')) {
  assert.ok(args.includes('default_permissions="ai-task-workspace"'));
  assert.ok(args.includes('permissions.ai-task-workspace.network.enabled=false'));
  fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], 'Codex made the change');
} else {
  const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]));
  assert.equal(settings.sandbox.failIfUnavailable, true);
  assert.equal(settings.permissions.blockReadsOutsideWorkingDirectories, true);
  console.log(JSON.stringify({ result: 'Claude Code made the change' }));
}
`, { mode: 0o700 });

  const { base, create } = await startServer(context, {
    AI_TASK_CODEX_BIN: fakeAgent,
    AI_TASK_CLAUDE_BIN: fakeAgent,
  });
  for (const provider of ['codex', 'claude']) {
    const project = await create('/projects', { name: provider, agent: { provider, codeDirectory: source } });
    const current = await (await fetch(base + '/projects/' + project.id)).json();
    const [todo, working, review] = current.columns;
    const picture = randomUUID();
    const content = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Project instructions for the task' }] },
        { type: 'noteAttachment', attrs: { id: picture } },
      ],
    };
    const note = new FormData();
    note.append('details', JSON.stringify({ id: randomUUID(), title: 'Context', content, attachmentIds: [picture] }));
    note.append('files', new Blob([png], { type: 'image/png' }), 'note-photo.png');
    assert.equal((await fetch(base + '/projects/' + project.id + '/notes', { method: 'POST', body: note })).status, 201);

    const manual = await create('/columns/' + working.id + '/tasks', { title: 'Manual task' });
    assert.equal(manual.agentRun, null);
    const response = await fetch(base + '/columns/' + todo.id + '/tasks', {
      method: 'POST', body: draft({ title: 'Implement sample task' }, 'task-photo.png'),
    });
    assert.equal(response.status, 201);
    const queued = await response.json();
    assert.equal(queued.agentRun.state, 'queued');
    let task;
    for (let attempt = 0; attempt < 60; attempt++) {
      task = await (await fetch(base + '/tasks/' + queued.id)).json();
      if (['succeeded', 'failed'].includes(task.agentRun.state)) break;
      await delay(150);
    }
    assert.equal(task.agentRun.state, 'succeeded', task.agentRun.message);
    assert.match(task.agentRun.message, /made the change/);
    assert.equal(task.columnId, review.id);
    assert.equal(await readFile(join(task.agentRun.workspace, 'index.txt'), 'utf8'), 'modified in the copy');
    assert.equal(await readFile(join(source, 'index.txt'), 'utf8'), 'source before the agent');
  }
});
