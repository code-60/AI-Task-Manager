
import { randomUUID } from 'node:crypto';
import * as z from 'zod/v4';
import { maxTaskTagLength, maxTaskTags, normalizeTaskTags } from '../shared/task-tags.ts';

const text = z.string().trim();
export const authorSchema = text.max(100).optional();
export const versionSchema = z.int().positive().optional();
export const taskSchema = z.object({
  title: text.min(1).max(180),
  description: z.string().max(100000),
  columnId: text.min(1).max(36),
  tags: z.array(z.string()).transform(normalizeTaskTags).pipe(z.array(z.string().max(maxTaskTagLength)).max(maxTaskTags)),
  assignee: text.max(100),
  state: z.enum(['free', 'doing', 'waiting']),
  now: text.max(500),
  next: text.max(500),
  wait: z.object({
    type: z.enum(['owner', 'person', 'date', 'task', 'release']),
    target: text.max(200).default(''),
    asked: z.boolean().default(false),
  }).nullable(),
  review: z.record(z.string(),z.unknown()).describe('Optional kind (task, feature, release, bug), stage (new, written, built, verified), platform, buildVersion, commit, parent, derivedFrom, duplicateOf, checks, where, previous, rollback, tasks. Lists replace the whole field.'),
  priority:z.enum(['low','normal','high','urgent']),
  notBefore:z.iso.date().nullable(),
  figTask: text.max(100).regex(/^(?:t-[a-z0-9_-]+)?$/i),
  privateFiles: z.array(z.int().min(0).max(19)).max(20),
  author: authorSchema,
  version: versionSchema,
}).partial();

export const entrySchema = z.object({ author: authorSchema, text: z.string().max(24000).refine((s) => s.trim()) });

export function migrateWork(db, all, get, run) {
  const projects = all('PRAGMA table_info(projects)').map((row) => row.name);
  if (!projects.includes('prefix')) db.exec('ALTER TABLE projects ADD COLUMN prefix TEXT');
  if (!projects.includes('nextNumber')) db.exec('ALTER TABLE projects ADD COLUMN nextNumber INTEGER NOT NULL DEFAULT 1');
  const columns = new Set(all('PRAGMA table_info(tasks)').map((row) => row.name));
  const fields = {
    doneSince:'INTEGER', priority:"TEXT NOT NULL DEFAULT 'normal'", notBefore:'TEXT',
    number: 'TEXT', version: 'INTEGER NOT NULL DEFAULT 1', assignee: "TEXT NOT NULL DEFAULT ''",
    state: "TEXT NOT NULL DEFAULT 'free'", stateSince: 'INTEGER', now: "TEXT NOT NULL DEFAULT ''",
    next: "TEXT NOT NULL DEFAULT ''", wait: 'TEXT',
  };
  for (const [name, type] of Object.entries(fields)) {
    if (!columns.has(name)) db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
  }
  if (!columns.has('doneSince')) {
    db.exec('UPDATE tasks SET doneSince=coalesce(updatedAt,createdAt) WHERE columnId IN (SELECT id FROM columns WHERE done=1)');
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS task_numbers ON tasks(number);
    CREATE UNIQUE INDEX IF NOT EXISTS project_prefixes ON projects(prefix);
    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      text TEXT NOT NULL, author TEXT, createdAt INTEGER NOT NULL, obsolete INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS entries_by_task ON entries(taskId);
    CREATE TABLE IF NOT EXISTS task_history (
      id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      author TEXT, createdAt INTEGER NOT NULL, action TEXT NOT NULL, previousDescription TEXT
    );
    CREATE INDEX IF NOT EXISTS history_by_task ON task_history(taskId);
  `);
  for (const { id, name } of all('SELECT id, name FROM projects WHERE prefix IS NULL ORDER BY rowid')) {
    assignPrefix(id, name, get, run);
  }
  for (const row of all(`SELECT t.id, c.projectId FROM tasks t JOIN columns c ON t.columnId=c.id
                         WHERE t.number IS NULL ORDER BY t.rowid`)) {
    run('UPDATE tasks SET number=? WHERE id=?', nextNumber(row.projectId, get), row.id);
  }
}

export function assignPrefix(id, name, get, run) {
  const words = name.toUpperCase().match(/[\p{L}\p{N}]+/gu) ?? ['TM'];
  const base = words.length === 1 ? words[0].slice(0, 3) : words.map((word) => word[0]).join('').slice(0, 5);
  let prefix = base;
  for (let n = 2; get('SELECT 1 FROM projects WHERE prefix=?', prefix); n++) prefix = base + n;
  run('UPDATE projects SET prefix=? WHERE id=?', prefix, id);
}

export function nextNumber(projectId, get) {
  const row = get('UPDATE projects SET nextNumber=nextNumber+1 WHERE id=? RETURNING prefix,nextNumber-1 AS seq', projectId);
  return row.prefix + '-' + row.seq;
}

export function filtersMatch(item, filters) {
  const { assignee, columnId, tag, state } = filters;
  return (!columnId || columnId === item.columnId) && (!state || state === item.state) &&
    (!assignee || (assignee === 'none' ? !item.assignee : item.assignee === assignee)) && (!tag || item.tags.includes(tag));
}

export function searchCards(items, filters, get, all) {
  const q = String(filters.q ?? '').trim().toLowerCase();
  const results = [];
  const limit = Math.max(1, Math.min(100, Number(filters.limit) || 20));
  const exact = (item) => item.number.toLowerCase() === q || (q.length >= 8 && item.id.startsWith(q));
  if (q) items.sort((a, b) => Number(exact(b)) - Number(exact(a)));
  for (const item of items) {
    if (!filtersMatch(item, filters)) continue;
    const match = (text) => text.toLowerCase().includes(q);
    let source = item.title;
    if (!exact(item) && !match(source)) {
      source = get('SELECT description FROM tasks WHERE id=?', item.id).description;
      if (!match(source)) source = all('SELECT text FROM entries WHERE taskId=? ORDER BY rowid DESC', item.id)
        .find((row) => match(row.text))?.text;
      if (!source) continue;
    }
    const start = Math.max(0, source.toLowerCase().indexOf(q) - 60);
    const snippet = (start ? '…' : '') + source.slice(start, start + 170).trim() + (source.length > start + 170 ? '…' : '');
    results.push({ ...item, snippet });
    if (results.length >= limit) break;
  }
  return results;
}

export function historyRow(run, id, author, action, previousDescription = null) {
  run('INSERT INTO task_history (id,taskId,author,createdAt,action,previousDescription) VALUES (?,?,?,?,?,?)',
    randomUUID(), id, author?.trim() || null, Date.now(), action, previousDescription);
}
