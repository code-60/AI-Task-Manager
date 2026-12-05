import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('serves an uploaded attachment from a hidden data directory', { timeout: 10_000 }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ai-task-attachments-'));
  const server = spawn(process.execPath, ['server/index.mjs'], {
    env: { ...process.env, AI_TASK_DATA_DIR: join(directory, '.data'), AI_TASK_PORT: '0' },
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
  const task = await create('/columns/' + columns[0].id + '/tasks', { title: 'Test task' });

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO++Jx0AAAAASUVORK5CYII=', 'base64');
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
