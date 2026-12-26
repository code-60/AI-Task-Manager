import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import * as z from 'zod/v4';
import { ideaStatuses, resources } from '../shared/planning.ts';

const title = z.string().trim().min(1).max(180);
const ideaFields = {
  description: z.string().max(100_000).optional(),
  status: z.enum(Object.keys(ideaStatuses)).optional(),
  reason: z.string().trim().max(2000).optional(),
};
const versioned = { id: z.uuid(), version: z.int().positive() };
export const planningAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('createIdea'), title, ...ideaFields }),
  z.strictObject({ action: z.literal('editIdea'), ...versioned, title: title.optional(), ...ideaFields }),
  z.strictObject({
    action: z.literal('createTask'), ...versioned, title: title.optional(),
    author: z.string().trim().max(100).optional(),
  }),
  z.strictObject({
    action: z.literal('join'), resource: z.enum(Object.keys(resources)),
    session: z.string().trim().min(1).max(100), reason: z.string().trim().min(1).max(500),
  }),
  z.strictObject({ action: z.literal('leave'), id: z.uuid() }),
]);

// The build scripts own this lock. Never create, acquire or release it here.
function readOwner(path) {
  for (const name of ['owner', 'owner.txt', 'owner.json']) {
    let file;
    try {
      file = openSync(join(path, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = fstatSync(file);
      if (!info.isFile() || info.size > 4096) continue;
      const bytes = Buffer.alloc(info.size);
      const text = bytes.toString('utf8', 0, readSync(file, bytes)).trim();
      if (!text) continue;
      if (!text.startsWith('{')) return { session: text };
      const data = JSON.parse(text);
      const session = data.session ?? data.owner;
      const reason = data.reason ?? data.purpose;
      return {
        session: typeof session === 'string' ? session : undefined,
        reason: typeof reason === 'string' ? reason : undefined,
      };
    } catch {
      // The owner metadata is optional and may change between reads.
    } finally {
      if (file !== undefined) closeSync(file);
    }
  }
}

function heavyState(path) {
  if (!path) return { state: 'unconfigured' };
  if (!isAbsolute(path) || basename(path) !== 'heavy.lock') return { state: 'unavailable' };
  try {
    const info = lstatSync(path);
    if (!info.isDirectory()) return { state: 'unavailable' };
    return { state: 'held', since: Math.floor(info.birthtimeMs || info.ctimeMs), ...readOwner(path) };
  } catch (error) {
    if (error.code === 'ENOENT') {
      try {
        if (lstatSync(dirname(path)).isDirectory()) return { state: 'free' };
      } catch {
        // Missing parent directory must not be mistaken for a free resource.
      }
    }
    return { state: 'unavailable' };
  }
}

export function createPlanning({ db, run, get, all, transaction, RequestError, project, insertTask }) {
  function migrate() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ideas (
        id TEXT PRIMARY KEY,
        projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updatedAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ideas_by_project ON ideas(projectId);
      CREATE TABLE IF NOT EXISTS idea_tasks (
        taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        ideaId TEXT NOT NULL REFERENCES ideas(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS tasks_by_idea ON idea_tasks(ideaId);
      CREATE TABLE IF NOT EXISTS resource_queue (
        id TEXT PRIMARY KEY,
        projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        resource TEXT NOT NULL,
        session TEXT NOT NULL,
        reason TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        acquiredAt INTEGER,
        UNIQUE(projectId, resource, session)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_holder ON resource_queue(projectId, resource)
        WHERE acquiredAt IS NOT NULL;
    `);
  }

  function ideaForTask(id) {
    return get(`
      SELECT i.id, i.title FROM idea_tasks l JOIN ideas i ON i.id = l.ideaId WHERE l.taskId = ?
    `, id) ?? null;
  }

  function read(projectId) {
    const selected = project(projectId);
    const ideas = all(`
      SELECT id, title, description, status, reason, version, updatedAt FROM ideas
      WHERE projectId = ? ORDER BY rowid DESC
    `, projectId);
    const byId = new Map(ideas.map((idea) => {
      idea.tasks = [];
      return [idea.id, idea];
    }));
    for (const { ideaId, archived, done, ...task } of all(`
      SELECT l.ideaId, t.id, t.number, t.title, c.name AS columnName,
        t.archivedAt IS NOT NULL AS archived, c.done
      FROM idea_tasks l JOIN tasks t ON t.id = l.taskId JOIN columns c ON c.id = t.columnId
      WHERE c.projectId = ? ORDER BY l.rowid
    `, projectId)) {
      byId.get(ideaId)?.tasks.push({ ...task, archived: Boolean(archived), done: Boolean(done) });
    }
    const queue = all(`
      SELECT id, resource, session, reason, createdAt, acquiredAt FROM resource_queue
      WHERE projectId = ? ORDER BY rowid
    `, projectId);
    return { ideas, queue, heavy: heavyState(selected.heavyLock) };
  }

  function writeIdea(projectId, change) {
    const previous = change.action === 'createIdea' ? null
      : get('SELECT * FROM ideas WHERE projectId = ? AND id = ?', projectId, change.id);
    if (change.action !== 'createIdea') {
      if (!previous) throw new RequestError(404, 'Идея не найдена.');
      if (change.version !== previous.version) {
        throw new RequestError(409, 'Идея изменилась. Откройте её снова, чтобы увидеть новую версию.');
      }
    }
    if (change.action === 'createTask') {
      const column = get('SELECT id FROM columns WHERE projectId = ? AND isPlanning = 1', projectId);
      if (!column) throw new RequestError(409, 'На доске нет колонки планирования.');
      const task = insertTask(column.id, {
        title: change.title ?? previous.title, description: previous.description, author: change.author,
      });
      run('INSERT INTO idea_tasks (taskId, ideaId) VALUES (?, ?)', task.id, previous.id);
      run('UPDATE ideas SET version = version + 1, updatedAt = ? WHERE id = ?', Date.now(), previous.id);
      return task.id;
    }
    const { title, description, status, reason } = {
      description: '', status: 'discussion', reason: '', ...previous, ...change,
    };
    if (status === 'rejected' && !reason) throw new RequestError(400, 'Укажите причину отказа.');
    if (previous) {
      run(`
        UPDATE ideas SET title = ?, description = ?, status = ?, reason = ?, updatedAt = ?, version = version + 1
        WHERE id = ?
      `, title, description, status, reason, Date.now(), previous.id);
    } else {
      run(`
        INSERT INTO ideas (id, projectId, title, description, status, reason, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, randomUUID(), projectId, title, description, status, reason, Date.now());
    }
  }

  function joinQueue(projectId, { resource, session, reason }) {
    if (get('SELECT 1 FROM resource_queue WHERE projectId = ? AND resource = ? AND session = ?', projectId, resource, session)) {
      throw new RequestError(409, 'Сессия уже в очереди на этот ресурс.');
    }
    const occupied = get('SELECT 1 FROM resource_queue WHERE projectId = ? AND resource = ?', projectId, resource);
    const now = Date.now();
    run(`
      INSERT INTO resource_queue (id, projectId, resource, session, reason, createdAt, acquiredAt)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, randomUUID(), projectId, resource, session, reason, now, occupied ? null : now);
  }

  function leaveQueue(projectId, { id }) {
    const entry = get('DELETE FROM resource_queue WHERE projectId = ? AND id = ? RETURNING resource, acquiredAt', projectId, id);
    if (!entry) throw new RequestError(404, 'Сессия уже вышла из очереди.');
    if (entry.acquiredAt !== null) {
      run(`
        UPDATE resource_queue SET acquiredAt = ? WHERE id = (
          SELECT id FROM resource_queue WHERE projectId = ? AND resource = ? ORDER BY rowid LIMIT 1
        )
      `, Date.now(), projectId, entry.resource);
    }
  }

  function act(projectId, body) {
    const parsed = planningAction.safeParse(body);
    if (!parsed.success) throw new RequestError(400, 'Проверьте поля идеи или заявки на ресурс.');
    const change = parsed.data;
    const createdTaskId = transaction(() => {
      project(projectId);
      if (change.action === 'join') return joinQueue(projectId, change);
      if (change.action === 'leave') return leaveQueue(projectId, change);
      return writeIdea(projectId, change);
    });
    const plan = read(projectId);
    return createdTaskId ? { ...plan, createdTaskId } : plan;
  }

  return { migrate, read, act, ideaForTask };
}
