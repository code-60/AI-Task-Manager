import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openStore } from '../server/store.mjs';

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
  const { base, create, project, columns } = await startServer(context);
  const task = await create('/columns/' + columns[0].id + '/tasks', { title: 'Test task' });
  assert.ok(task.createdAt > 0);
  assert.equal(task.updatedAt, task.createdAt);

  const upload = new FormData();
  upload.append('files', new Blob([png], { type: 'image/png' }), 'скриншот.png');
  const saved = await fetch(base + '/tasks/' + task.id + '/attachments', { method: 'POST', body: upload });
  assert.equal(saved.status, 201);
  const { updatedAt, attachments: [attachment] } = await saved.json();
  assert.ok(updatedAt > task.updatedAt);
  const url = base + '/attachments/' + attachment.id;

  const preview = await fetch(url);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);

  const download = await fetch(url + '?download=1');
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);

  const getBoardTask = async () => (await (await fetch(base + '/projects/' + project.id)).json()).columns[0].tasks[0];
  const summary = await getBoardTask();
  assert.equal(summary.photoId, attachment.id);
  assert.equal(summary.updatedAt, updatedAt);
  const thumbnail = await fetch(url + '/thumbnail');
  assert.equal(thumbnail.status, 200);
  assert.equal(thumbnail.headers.get('content-type'), process.platform === 'darwin' ? 'image/jpeg' : 'image/png');
  const previewBytes = Buffer.from(await thumbnail.arrayBuffer());
  assert.deepEqual(previewBytes.subarray(0, 2), process.platform === 'darwin' ? Buffer.from([0xff, 0xd8]) : png.subarray(0, 2));

  const caption = await fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ caption: 'Screenshot' }),
  });
  assert.equal(caption.status, 200);
  const captioned = await caption.json();
  assert.equal(captioned.createdAt, task.createdAt);
  assert.ok(captioned.updatedAt > updatedAt);
  assert.equal((await fetch(url, { method: 'DELETE' })).status, 204);
  const withoutPhoto = await getBoardTask();
  assert.equal(withoutPhoto.photoId, null);
  assert.ok(withoutPhoto.updatedAt > captioned.updatedAt);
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
    body: draft({ title: 'Task', description: 'Original text', tags: [' Дизайн  интерфейса ', 'дизайн интерфейса', 'Срочно'] }, 'первый.png'),
  });
  assert.equal(created.status, 201);
  const task = await created.json();
  assert.equal(task.description, 'Original text');
  assert.deepEqual(task.tags, ['Дизайн интерфейса', 'Срочно']);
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
  assert.deepEqual(updated.tags, task.tags);
  assert.equal(updated.createdAt, task.createdAt);
  assert.ok(updated.updatedAt > task.updatedAt);
  assert.deepEqual(updated.attachments.map((attachment) => attachment.filename), ['первый.png', 'второй.png']);
  const movedBoard = await (await fetch(base + '/projects/' + project.id)).json();
  assert.deepEqual(movedBoard.columns.find(({ id }) => id === next.id).tasks[0].tags, task.tags);
  const invalidTags = await fetch(taskUrl, {
    method: 'PATCH',
    body: draft({ title: updated.title, description: updated.description, tags: [null] }, 'не сохранится.png'),
  });
  assert.equal(invalidTags.status, 400);
  assert.equal((await readdir(join(dataDirectory, 'attachments'))).length, 2);

  const cleared = await fetch(taskUrl, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: updated.title, description: updated.description, tags: [] }),
  });
  assert.equal(cleared.status, 200);
  const untagged = await cleared.json();
  assert.deepEqual(untagged.tags, []);
  assert.ok(untagged.updatedAt > updated.updatedAt);
  assert.deepEqual(untagged.attachments, updated.attachments);
  const changedBoard = await (await fetch(base + '/projects/' + project.id)).json();
  assert.deepEqual(changedBoard.columns.find(({ id }) => id === next.id).tasks[0].tags, []);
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
    const [planning, todo, working, review] = current.columns;
    assert.equal(planning.name, 'Планирование');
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
    const initialColumn = provider === 'codex' ? todo : planning;
    const response = await fetch(base + '/columns/' + initialColumn.id + '/tasks', {
      method: 'POST', body: draft({ title: 'Implement sample task' }, 'task-photo.png'),
    });
    assert.equal(response.status, 201);
    const initial = await response.json();
    let queued = initial;
    if (initialColumn === planning) {
      assert.equal(initial.agentRun, null);
      const moved = await fetch(base + '/tasks/' + initial.id + '/position', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ columnId: todo.id }),
      });
      assert.equal(moved.status, 200);
      queued = await moved.json();
      assert.equal(queued.id, initial.id);
      assert.deepEqual(queued.attachments, initial.attachments);
    }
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

test('links a local FigEditAI file independently of the project folder and preserves the original', async (context) => {
  const { base, project, dataDirectory } = await startServer(context);
  const url = base + '/projects/' + project.id;
  const directory = await realpath(dirname(dataDirectory));
  const file = join(directory, 'Мой макет.fig');
  await writeFile(file, 'design');
  const edit = (fields) => fetch(url, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: project.name, ...fields }),
  });
  const openDesign = () => fetch(url + '/design/open', { method: 'POST' });
  assert.equal(project.designFile, null);
  assert.equal((await openDesign()).status, 400);
  const folder = join(directory, 'folder.fig');
  await mkdir(folder);
  for (const designFile of ['relative.fig', folder, join(directory, 'missing.fig'), join(dataDirectory, 'tasks.sqlite')]) {
    assert.equal((await edit({ designFile })).status, 400);
  }
  const linked = await (await edit({ designFile: file })).json();
  assert.equal(linked.designFile, file);
  assert.equal(linked.codeDirectory, null);
  assert.equal(linked.agent, null);
  assert.equal((await (await fetch(url)).json()).project.designFile, file);
  await rm(file);
  assert.equal((await openDesign()).status, 400);
  assert.equal((await (await edit({})).json()).designFile, file);
  await writeFile(file, 'design');
  assert.equal((await (await edit({ designFile: null })).json()).designFile, null);
  assert.equal((await openDesign()).status, 400);
  assert.equal(await readFile(file, 'utf8'), 'design');
  await edit({ designFile: file });
  assert.equal((await fetch(url, { method: 'DELETE' })).status, 204);
  assert.equal(await readFile(file, 'utf8'), 'design');
});

test('adds planning first on existing boards while keeping cards and executor settings', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ai-task-migration-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const location = join(directory, 'tasks.sqlite');
  const old = new DatabaseSync(location);
  old.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, color TEXT NOT NULL, createdAt INTEGER NOT NULL);
    CREATE TABLE project_agents (projectId TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, provider TEXT NOT NULL, codeDirectory TEXT NOT NULL);
    CREATE TABLE columns (id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, position INTEGER NOT NULL, done INTEGER NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, columnId TEXT NOT NULL REFERENCES columns(id), title TEXT NOT NULL, description TEXT NOT NULL, position INTEGER NOT NULL);
    INSERT INTO projects VALUES ('project', 'Existing board', '', 'clay', 0);
    INSERT INTO projects VALUES ('deferred', 'Board with deferred work', '', 'clay', 0);
    INSERT INTO columns VALUES ('todo', 'project', 'К выполнению', 0, 0);
    INSERT INTO columns VALUES ('custom', 'project', 'Custom column', 1, 0);
    INSERT INTO columns VALUES ('deferred-todo', 'deferred', 'К выполнению', 0, 0);
    INSERT INTO columns VALUES ('deferred-plan', 'deferred', 'Отложено', 1, 0);
    INSERT INTO tasks VALUES ('legacy', 'todo', 'Existing card', '', 0);
    INSERT INTO tasks VALUES ('deferred-card', 'deferred-plan', 'Existing draft', '', 0);
  `);
  old.prepare("INSERT INTO project_agents VALUES ('project', 'codex', ?)").run(directory);
  old.close();

  const store = openStore(location);
  try {
    assert.deepEqual({ ...store.board('project').project.agent }, { provider: 'codex', codeDirectory: directory });
    assert.equal(store.board('project').project.codeDirectory, directory);
    assert.equal(store.board('project').project.designFile, null);
    const [planning, todo, custom] = store.board('project').columns;
    assert.equal(planning.name, 'Планирование');
    assert.equal(planning.position, 0);
    assert.equal(todo.id, 'todo');
    assert.equal(todo.tasks[0].id, 'legacy');
    assert.equal(custom.id, 'custom');
    const [deferredPlan, deferredTodo] = store.board('deferred').columns;
    assert.equal(deferredPlan.id, 'deferred-plan');
    assert.equal(deferredPlan.tasks[0].id, 'deferred-card');
    assert.equal(deferredTodo.id, 'deferred-todo');
    assert.equal(store.taskDetails('legacy').createdAt, null);
    assert.equal(store.taskDetails('legacy').updatedAt, null);
    assert.deepEqual(store.taskDetails('legacy').tags, []);
    const edited = store.editTask('legacy', { title: 'Updated card', description: '' }, []);
    assert.equal(edited.createdAt, null);
    assert.ok(edited.updatedAt > 0);
    store.setTaskArchived('legacy', true);
    const task = store.createTask(todo.id, { title: 'Still automatic', description: '' }, []);
    assert.equal(store.claimMcpTask('project'), null);
    assert.equal(store.claimAgentRun().taskId, task.id);
    const draft = store.createTask(planning.id, { title: 'Draft', description: '' }, []);
    assert.equal(draft.agentRun, null);
    assert.equal(store.claimAgentRun(), undefined);
    const ready = store.editTask(draft.id, { title: 'Ready', description: 'Final text', columnId: todo.id }, []);
    assert.equal(ready.agentRun.state, 'queued');
    assert.equal(store.moveTask(draft.id, planning.id, null).agentRun.state, 'cancelled');
    assert.equal(store.claimAgentRun(), undefined);
    const rescheduled = store.moveTask(draft.id, todo.id, null);
    assert.equal(rescheduled.agentRun.state, 'queued');
    assert.equal(rescheduled.description, 'Final text');
    const saved = store.editProject('project', { name: 'Existing board', description: '', color: 'clay', agent: null });
    assert.equal(saved.agent, null);
    assert.equal(saved.codeDirectory, directory);
  } finally {
    store.close();
  }
  const reopened = openStore(location);
  try {
    assert.deepEqual(reopened.board('project').columns.map(({ name }) => name), ['Планирование', 'К выполнению', 'Custom column']);
    assert.equal(reopened.board('deferred').columns.length, 2);
  } finally {
    reopened.close();
  }
});

async function connectMcp(context, dataDirectory) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['server/mcp.mjs'],
    env: { ...process.env, AI_TASK_DATA_DIR: dataDirectory },
    stderr: 'inherit',
  });
  context.after(() => client.close());
  await client.connect(transport);
  return client;
}

test('MCP installation marks only the specified release and unlocks its waiting tasks', { timeout: 10_000 }, async (context) => {
  const {base,create,dataDirectory} = await startServer(context);
  const codeDirectory = join(dirname(dataDirectory),'code');
  await mkdir(codeDirectory);
  const {id:projectId} = await create('/projects',{name:'Delivery',codeDirectory});
  const other = await create('/projects',{name:'Other',codeDirectory});
  const {columns:[planning,todo]} = await (await fetch(base+'/projects/'+projectId)).json();
  const release = await create('/columns/'+planning.id+'/tasks',{
    title:'Release v3',review:{kind:'release',buildVersion:'3',where:'Test Mac',rollback:'Restore v2'},
  });
  const waiting = await create('/columns/'+todo.id+'/tasks',{
    title:'Verify v3',state:'waiting',wait:{type:'release',target:release.number},
  });
  const client = await connectMcp(context,dataDirectory);
  const call = (name,args) => client.callTool({name,arguments:{projectId,...args}});
  const read = async (taskId) => JSON.parse((await call('get_card',{taskId})).content[0].text).task;
  const claim = () => call('claim_task',{taskId:waiting.number,session:'Blue'});
  const mark = (patch) => call('mark_release_installed',{
    taskId:release.number,author:'Blue',version:release.version,...patch,
  });

  assert.equal((await read(waiting.id)).ready,false);
  assert.ok((await claim()).isError);
  for (const patch of [{author:' '},{version:undefined},{projectId:other.id},{taskId:waiting.id,version:waiting.version}]) {
    assert.ok((await mark(patch)).isError);
  }
  const stale = await mark({version:release.version+1});
  assert.ok(stale.isError);
  assert.equal(JSON.parse(stale.content[0].text).status,409);
  assert.equal((await read(release.id)).review.installed,false);

  const result = await mark();
  assert.ok(!result.isError,result.content[0].text);
  assert.deepEqual(JSON.parse(result.content[0].text),{
    task:{number:release.number,state:release.state,version:release.version+1},
  });
  const installed = await read(release.id);
  assert.equal(installed.review.installed,true);
  assert.ok(installed.review.installedAt);
  assert.equal(installed.columnId,planning.id);
  const record = installed.review.installations[0];
  assert.equal(record.author,'Blue');
  assert.equal(record.buildVersion,'3');
  assert.equal(record.where,'Test Mac');
  assert.equal(record.rollback,'Restore v2');
  assert.equal(record.hashes,undefined);
  assert.ok((await mark({version:installed.version})).isError);
  assert.equal((await read(release.id)).review.installations.length,1);
  const opened = await read(waiting.id);
  assert.equal(opened.ready,true);
  assert.equal(opened.version,waiting.version);
  assert.equal(opened.state,'waiting');
  assert.ok(!(await claim()).isError);
});

test('serves and reserves project cards through MCP with notes and original files', { timeout: 20_000 }, async (context) => {
  const { base, create, project, columns, dataDirectory } = await startServer(context);
  const source = join(dirname(dataDirectory), 'code');
  await mkdir(source);
  const changed = await fetch(base + '/projects/' + project.id, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'MCP board', codeDirectory: source, agent: null }),
  });
  assert.equal(changed.status, 200);
  const linked = await changed.json();
  assert.equal(linked.agent, null);
  assert.ok(linked.codeDirectory.endsWith('/code'));
  const [planning, todo, working, review] = columns;
  const planned = await create('/columns/' + planning.id + '/tasks', { title: 'Still a draft' });
  const response = await fetch(base + '/columns/' + todo.id + '/tasks', {
    method: 'POST', body: draft({ title: 'Inspect the image', description: 'Use the notes', tags: ['Фото'] }, 'card.png'),
  });
  assert.equal(response.status, 201);
  const task = await response.json();
  assert.equal(task.agentRun, null);

  const picture = randomUUID();
  const note = new FormData();
  note.append('details', JSON.stringify({
    id: randomUUID(), title: 'Project note', attachmentIds: [picture],
    content: { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Project background' }] },
      { type: 'noteAttachment', attrs: { id: picture } },
    ] },
  }));
  const soundBytes = Buffer.from('sample original bytes');
  note.append('files', new Blob([soundBytes], { type: 'audio/wav' }), 'note-audio.wav');
  assert.equal((await fetch(base + '/projects/' + project.id + '/notes', { method: 'POST', body: note })).status, 201);
  const designFile = join(source, 'Design.fig');
  await writeFile(designFile, 'design');
  const privateProject = await create('/projects', { name: 'Design only', designFile });
  assert.equal(privateProject.designFile, await realpath(designFile));

  const connect = () => connectMcp(context,dataDirectory);
  const [client, rival] = await Promise.all([connect(), connect()]);
  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  for (const name of ['list_projects','list_tasks','get_note','get_task','claim_task','recover_claim','submit_task','read_attachment',
    'create_task','update_task','set_task_state','move_task','search_tasks','add_entry','attach_file','review_task','record_chat_answer']) assert.ok(tools.includes(name));
  const call = (name, args) => client.callTool({ name, arguments: args });
  const payload = (result) => {
    assert.equal(Boolean(result.isError), false, result.content[0]?.text);
    return JSON.parse(result.content[0].text);
  };
  // A write receipt must stay small regardless of card text, history or file count.
  const receipt = (result) => {
    const saved = payload(result);
    assert.deepEqual(Object.keys(saved.task).sort(),['number','state','version']);
    assert.ok(result.content[0].text.length < 200);
    return saved;
  };
  const card = async (ref) => payload(await call('get_card',ref)).task;
  const scope = { projectId: project.id, taskId: task.id };
  assert.deepEqual(payload(await call('list_projects', {})).projects.map(({ id }) => id), [project.id]);
  assert.ok((await call('list_tasks', { projectId: privateProject.id })).isError);
  const page = (number) => call('list_tasks',{projectId:project.id,page:number,pageSize:1}).then(payload);
  const firstPage = await page(1);
  assert.equal(firstPage.total,2);
  assert.equal(firstPage.nextPage,2);
  assert.deepEqual(firstPage.tasks.map((row) => row.id),[planned.id]);
  const lastPage = await page(firstPage.nextPage);
  assert.equal(lastPage.nextPage,null);
  assert.deepEqual(lastPage.tasks.map((row) => row.id),[task.id]);
  assert.equal('description' in lastPage.tasks[0],false);
  assert.equal('now' in lastPage.tasks[0],false);
  assert.deepEqual((await page(3)).tasks,[]);
  assert.ok((await call('list_tasks',{projectId:project.id,pageSize:101})).isError);
  const listed = payload(await call('list_tasks', { projectId: project.id })).tasks;
  assert.deepEqual(listed.find(({ id }) => id === task.id).tags, ['Фото']);
  assert.equal(listed.find(({ id }) => id === planned.id).available, false);
  assert.equal(listed.find(({ id }) => id === task.id).available, true);
  assert.ok((await call('claim_task', { projectId: project.id, taskId: planned.id })).isError);

  const view = payload(await call('get_task', scope));
  assert.equal(view.task.description, 'Use the notes');
  assert.equal(view.notes.length, 1);
  const noteId = view.notes[0].id;
  assert.deepEqual(view.notes, [{id:noteId,title:'Project note'}]);
  const read = payload(await call('get_note',{projectId:project.id,noteId})).note;
  assert.match(read.content,/Project background/);
  assert.equal(read.attachments[0].id, picture);
  const rich = payload(await call('get_note',{projectId:project.id,noteId,format:'json'})).note;
  assert.equal(rich.content.content[0].content[0].text,'Project background');
  const otherProject = await create('/projects',{name:'Separate',codeDirectory:source});
  assert.ok((await call('get_note',{projectId:otherProject.id,noteId})).isError);
  assert.ok((await call('get_note',{projectId:privateProject.id,noteId})).isError);
  assert.equal(view.task.attachments[0].filename, 'card.png');
  const image = await call('read_attachment', { ...scope, id: task.attachments[0].id, kind: 'task' });
  assert.equal(Boolean(image.isError), false);
  assert.deepEqual(Buffer.from(image.content[1].data, 'base64'), png);
  const audio = payload(await call('read_attachment', { ...scope, id: picture, kind: 'note' }));
  assert.deepEqual(await readFile(audio.localPath), soundBytes);
  assert.ok((await call('read_attachment', { ...scope, id: picture, kind: 'task' })).isError);

  const claims = await Promise.all([call('claim_task', scope), rival.callTool({ name: 'claim_task', arguments: scope })]);
  const claimed = payload(claims.find((result) => !result.isError));
  assert.equal(claims.filter((result) => result.isError).length, 1);
  assert.equal(claimed.task.columnId, working.id);
  assert.equal(claimed.task.agent.provider, 'mcp');
  assert.deepEqual(claimed.notes,view.notes);
  assert.ok((await call('recover_claim',{...scope,session:'Blue'})).isError);
  assert.ok((await call('submit_task', { ...scope, claimId: randomUUID(), outcome: 'review', report: 'Wrong claim' })).isError);
  const report = { ...scope, claimId: claimed.claimId, outcome: 'review', report: 'Reviewed the image' };
  const completed = receipt(await call('submit_task', report)).task;
  assert.equal((await card(scope)).columnId, review.id);
  assert.deepEqual(receipt(await call('submit_task', report)).task,completed);
  assert.equal((await card(scope)).agent.report, 'Reviewed the image');
  assert.equal((await (await fetch(base + '/tasks/' + task.id)).json()).agentRun.state, 'succeeded');

  const board = {projectId:project.id};
  const created = receipt(await call('create_task', {...board,title:'Parallel',columnId:todo.id,assignee:'Blue',description:'x'.repeat(19000)})).task;
  const ref = {...board,taskId:created.number};
  const other = await card(ref);
  assert.equal(other.description.length,19000);
  assert.equal(other.version,created.version);
  assert.equal(payload(await call('claim_task',{...board,session:'Red'})).task,null);
  for (const args of [{...ref,session:'Red'},ref,{...ref,taskId:other.id,session:'Red'}]) {
    const refused = await call('claim_task',args);
    assert.ok(refused.isError);
    assert.match(refused.content[0].text,/назначена другой сессии/);
  }
  const unchanged = payload(await call('get_card',ref)).task;
  assert.equal(unchanged.version,other.version);
  assert.equal(unchanged.assignee,'Blue');
  assert.equal(unchanged.columnId,todo.id);
  assert.equal(unchanged.agent,null);
  const blocked = receipt(await call('set_task_state',{...ref,state:'waiting',wait:{type:'task',target:planned.number}}));
  const premature = await call('claim_task',{...ref,session:'Blue'});
  assert.ok(premature.isError);
  assert.match(premature.content[0].text,/ожидания/);
  const waiting = await card(ref);
  assert.equal(waiting.version,blocked.task.version);
  assert.equal(waiting.wait.target,planned.number);
  assert.equal(waiting.columnId,todo.id);
  assert.equal(waiting.agent,null);
  receipt(await call('set_task_state',{...ref,state:'free'}));
  const owned = payload(await call('claim_task',{...ref,session:'Blue'}));
  assert.equal(owned.task.assignee,'Blue');
  const active = {...ref,session:'Blue'};
  for (const args of [ref,{...ref,session:' '},{...ref,session:'Red'},{...active,projectId:otherProject.id}]) {
    const denied = await call('recover_claim',args);
    assert.ok(denied.isError);
    assert.ok(!denied.content[0].text.includes(owned.claimId));
  }
  const reconnected = await connect();
  const existing = payload(await reconnected.callTool({name:'recover_claim',arguments:active}));
  assert.deepEqual(existing,{claimId:owned.claimId});
  assert.deepEqual(payload(await call('recover_claim',active)),existing);
  const stillActive = await card(ref);
  assert.equal(stillActive.version,owned.task.version);
  assert.equal(stillActive.entries.length,0);
  assert.ok(!JSON.stringify(stillActive).includes(owned.claimId));
  receipt(await call('submit_task',{...ref,claimId:existing.claimId,report:'Released',outcome:'release'}));
  assert.ok((await call('recover_claim',active)).isError);
  assert.equal(payload(await call('get_task',ref)).task.id,other.id);
  assert.equal(payload(await call('get_task',{...ref,taskId:other.id.slice(0,8)})).task.id,other.id);
  const logged = receipt(await call('add_entry',{...ref,text:'Интеграция'+'x'.repeat(19000),author:'Blue'}));
  assert.equal(logged.entryId,(await card(ref)).entries[0].id);
  receipt(await call('mark_entry',{...ref,entryId:logged.entryId,obsolete:false,author:'Blue'}));
  assert.equal(payload(await call('search_tasks',{...board,q:'грац'})).tasks[0].id,other.id);
  const stale = await call('update_task',{...ref,version:other.version,title:'Stale'});
  assert.equal(stale.isError,true);
  assert.equal(JSON.parse(stale.content[0].text).status,409);
  assert.deepEqual(Object.keys(JSON.parse(stale.content[0].text).task).sort(),['number','state','version']);
  assert.ok(stale.content[0].text.length < 300);
  const single = payload(await call('get_card',ref));
  assert.equal(single.task.id,other.id);
  assert.equal(single.notes,undefined);
  const plan = payload(await call('update_planning',{...board,change:{action:'createIdea',title:'Example'}}));
  assert.equal(plan.ideas.length,1);
  assert.equal(payload(await call('get_planning',board)).ideas[0].id,plan.ideas[0].id);
  const edited = receipt(await call('update_task',{...ref,tags:['draft']})).task;
  assert.equal(edited.number,other.number);
  assert.equal((await card(ref)).title,other.title);
  assert.equal(receipt(await call('set_task_state',{...ref,state:'doing',now:'Testing'})).task.state,'doing');
  assert.equal(receipt(await call('move_task',{...ref,columnId:review.name})).task.state,'free');
  const moved = await card(ref);
  assert.equal(moved.columnId,review.id);
  assert.equal(moved.state,'free');
  assert.equal(moved.assignee,'Blue');
  assert.equal(moved.now,'Testing');
  const resumed = receipt(await call('update_task',{...ref,columnId:working.id,state:'doing'})).task;
  const done = receipt(await call('move_task',{...ref,columnId:columns.at(-1).id,version:resumed.version})).task;
  assert.equal(done.state,'free');
  assert.equal(done.version,resumed.version+1);
  assert.equal((await card(ref)).assignee,'Blue');
  await writeFile(join(source,'check.png'),png);
  const upload = receipt(await call('attach_file',{...ref,path:'check.png'}));
  assert.equal(upload.attachmentId,(await card(ref)).attachments[0].id);
  const restricted = receipt(await call('attach_file',{...ref,path:'check.png',private:true}));
  assert.equal(restricted.attachmentId,undefined);
  assert.equal((await card(ref)).attachments.length,1);
  assert.ok((await call('attach_file',{...ref,path:join(dataDirectory,'tasks.sqlite')})).isError);
  const worktree = join(source,'.claude','worktrees','Blue');
  const outside = join(dirname(dataDirectory),'shared');
  await mkdir(worktree,{recursive:true});
  await mkdir(outside);
  await writeFile(join(worktree,'preview.png'),png);
  await writeFile(join(source,'.claude','settings.json'),'{}');
  await writeFile(join(worktree,'.env'),'');
  await writeFile(join(outside,'document.pdf'),'example');
  await writeFile(join(outside,'file.pem'),'');
  await symlink(join(dataDirectory,'tasks.sqlite'),join(outside,'link'));
  const attach = (path) => call('attach_file',{...ref,path});
  const settings = (fields) => fetch(base+'/projects/'+project.id,{
    method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(fields),
  });
  receipt(await attach('.claude/worktrees/Blue/preview.png'));
  assert.equal((await card(ref)).attachments.at(-1).filename,'preview.png');
  assert.ok((await attach('.claude/settings.json')).isError);
  assert.ok((await attach(join(worktree,'.env'))).isError);
  const document = join(outside,'document.pdf');
  assert.ok((await attach(document)).isError);
  for (const invalid of [[dataDirectory],['relative'],[join(source,'.claude')],[document]]) {
    assert.equal((await settings({attachmentDirectories:invalid})).status,400);
  }
  const allowed = await (await settings({attachmentDirectories:[outside,outside]})).json();
  assert.deepEqual(allowed.attachmentDirectories,[await realpath(outside)]);
  const folders = payload(await call('list_projects',{})).projects.find((p) => p.id === project.id);
  assert.deepEqual(folders.attachmentDirectories, allowed.attachmentDirectories);
  const preserved = await (await settings({description:'Updated'})).json();
  assert.deepEqual(preserved.attachmentDirectories,allowed.attachmentDirectories);
  receipt(await attach(document));
  assert.equal((await card(ref)).attachments.at(-1).filename,'document.pdf');
  assert.ok((await attach(join(outside,'link'))).isError);
  assert.ok((await attach(join(outside,'file.pem'))).isError);
  const isolated = await create('/columns/'+(await (await fetch(base+'/projects/'+otherProject.id)).json()).columns[0].id+'/tasks',{title:'Separate'});
  assert.ok((await call('attach_file',{projectId:otherProject.id,taskId:isolated.id,path:document})).isError);
  await settings({attachmentDirectories:[]});
  assert.ok((await attach(document)).isError);
  const current = payload(await call('get_card',scope)).task;
  const decision = {...scope,taskId:current.number,version:current.version,action:'accept',author:'QA',reason:'Image verified'};
  assert.ok((await call('review_task',decision)).isError);
  assert.ok((await settings({reviewers:['QA']})).ok);
  for (const fields of [{author:'Other'},{reason:' '},{version:undefined},{action:'answer'},{projectId:otherProject.id}]) {
    assert.ok((await call('review_task',{...decision,...fields})).isError);
  }
  const approval = receipt(await call('review_task',decision)).task;
  const accepted = await card(scope);
  assert.equal(accepted.version,approval.version);
  assert.equal(accepted.review.decisions.at(-1).result,'accepted');
  assert.equal(accepted.review.decisions.at(-1).author,'QA');
  assert.equal(accepted.columnId,review.id);
  const revise = {...decision,action:'return',reason:'Check size'};
  const conflict = await call('review_task',revise);
  assert.ok(conflict.isError);
  assert.equal(JSON.parse(conflict.content[0].text).status,409);
  receipt(await call('review_task',{...revise,version:accepted.version}));
  const returned = await card(scope);
  assert.ok(returned.review.decisions[0].supersededAt);
  assert.equal(returned.review.decisions.at(-1).result,'returned');
  assert.equal(returned.review.decisions.at(-1).reason,revise.reason);
  assert.ok((await settings({reviewers:[]})).ok);
  assert.ok((await call('review_task',{...decision,version:returned.version})).isError);

  const hidden = await fetch(base+'/columns/'+planning.id+'/tasks',{
    method:'POST',body:draft({title:'Private',privateFiles:[0]},'internal-image.png')
  });
  const internal = await hidden.json();
  assert.equal(internal.attachments[0].private,true);
  const scopePrivate = {...board,taskId:internal.id};
  assert.equal(payload(await call('get_task',scopePrivate)).task.attachments.length,0);
  assert.ok((await call('read_attachment',{...scopePrivate,id:internal.attachments[0].id,kind:'task'})).isError);
  const asked = receipt(await call('ask_owner',{...scopePrivate,text:'Check?',options:['A','B']}));
  assert.equal(asked.questionId,(await card(scopePrivate)).review.questions[0].id);
  receipt(await call('update_task',{...scopePrivate,review:{questions:[],kind:'release'}}));
  const revised = await card(scopePrivate);
  assert.equal(revised.review.questions.length,1);
  assert.equal(revised.review.kind,'release');
  assert.equal(revised.review.questions[0].answers.length,0);
  const fromChat = {...scopePrivate,questionId:asked.questionId,version:revised.version,author:'Blue',text:'  Yes, option B  '};
  for (const patch of [{author:''},{text:' '},{version:asked.task.version},{questionId:randomUUID()},{taskId:task.id,version:returned.version}]) {
    assert.ok((await call('record_chat_answer',{...fromChat,...patch})).isError);
  }
  const answer = receipt(await call('record_chat_answer',fromChat));
  assert.ok((await call('record_chat_answer',{...fromChat,version:answer.task.version})).isError);
  const answered = await card(scopePrivate);
  assert.equal(answered.ownerPending,false);
  assert.equal(answered.review.questions[0].answers.length,1);
  const reply = answered.review.questions[0].answers[0];
  assert.equal(reply.text,fromChat.text);
  assert.equal(reply.source,'chat');
  assert.equal(reply.author,'Blue');
  const exported = base+'/tasks/'+internal.id+'/export/';
  assert.equal((await (await fetch(exported+'markdown')).text()).includes('internal-image.png'),false);
  assert.equal(Buffer.from(await (await fetch(exported+'zip')).arrayBuffer()).includes('internal-image.png'),false);
});

test('parallel PATCH requests preserve data, return conflicts and keep independent entries',async (context) => {
  const {base,create,columns,project} = await startServer(context);
  const task = await create('/columns/'+columns[0].id+'/tasks',{title:'First',description:'Original'});
  const url = base+'/tasks/'+task.number;
  const patch = (body) => fetch(url,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const changed = await (await patch({title:'Next'})).json();
  assert.equal(changed.description,'Original');
  const tagged = await (await patch({tags:['Test']})).json();
  assert.equal(tagged.title,'Next');
  const edits = await Promise.all(['A','B'].map((description) => patch({version:tagged.version,description})));
  assert.deepEqual(edits.map((r)=>r.status).sort(),[200,409]);
  const fresh = await edits.find((r)=>r.ok).json();
  assert.deepEqual((await edits.find((r)=>!r.ok).json()).task,fresh);
  assert.equal(fresh.history[0].previousDescription,'Original');
  const entries = '/tasks/'+task.id.slice(0,8)+'/entries';
  await Promise.all([create(entries,{text:'Важная строка'}),create(entries,{author:'C',text:'Second'})]);
  const saved = await (await fetch(url)).json();
  assert.equal(saved.entries.length,2);
  assert.equal(saved.entries.find((e)=>e.text==='Важная строка').author,null);
  assert.equal(saved.description,fresh.description);
  const results = await (await fetch(base+'/projects/'+project.id+'/search?tag=Test&q=ВАЖНАЯ')).json();
  assert.equal(results[0].snippet,'Важная строка');
  const blocker = await create('/columns/'+columns.at(-1).id+'/tasks',{title:'Blocker'});
  const waiting = await (await patch({state:'waiting', wait:{type:'task',target:blocker.id}})).json();
  assert.equal(waiting.ready,true);
  assert.equal(waiting.wait.target,blocker.number);
  assert.equal((await (await patch({state:'waiting', wait:{type:'date',target:'2000-02-29'}})).json()).ready,true);
  assert.equal((await (await patch({state:'waiting',wait:{type:'owner',asked:true}})).json()).ownerPending,true);
  assert.equal((await (await patch({state:'free'})).json()).wait,null);
});

test('downloads documents safely, keeps hashes and limits review to the configured names',async (context) => {
  const {base,columns,create} = await startServer(context);
  const project = await create('/projects',{name:'Release',reviewers:['QA']});
  const {columns:[planning]} = await (await fetch(base+'/projects/'+project.id)).json();
  const form = new FormData();
  form.append('details',JSON.stringify({title:'Delivery',review:{kind:'release'}}));
  for (const name of ['book.xlsx','doc.pdf','source.zip']) form.append('files',new Blob(['abc']),name);
  const response = await fetch(base+'/columns/'+planning.id+'/tasks',{method:'POST',body:form});
  assert.equal(response.status,201);
  const task = await response.json();
  assert.equal(task.attachments.length,3);
  const attachment = task.attachments[0];
  assert.equal(attachment.sha256,'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const download = await fetch(base+'/attachments/'+attachment.id);
  assert.ok(download.headers.get('content-disposition').includes('attachment'));
  assert.equal(await download.text(),'abc');
  const accept = (author) => fetch(base+'/tasks/'+task.number+'/review',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'accept',reason:'OK',author})});
  assert.equal((await accept('Nobody')).status,403);
  assert.equal((await accept('QA')).status,200);
  assert.equal((await fetch(base+'/attachments/'+attachment.id,{method:'DELETE'})).status,204);
  const current = await (await fetch(base+'/tasks/'+task.id)).json();
  assert.ok(current.review.decisions[0].supersededAt);
});
