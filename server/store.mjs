import { createPlanning } from './planning.mjs';
import { dirname, join } from 'node:path';
import { attachmentSourceAllowed, migrateFiles } from './files.mjs';
import { createReviews } from './reviews.mjs';
import { assignPrefix, nextNumber, migrateWork, filtersMatch, searchCards, historyRow, taskSchema, authorSchema, entrySchema } from './work.mjs';
import * as z from 'zod/v4';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const projectColors = ['clay', 'sage', 'iris', 'ocean', 'sand'];

const defaultColumns = [
  ['К выполнению', 0],
  ['В работе', 0],
  ['На проверке', 0],
  ['Готово', 1],
];

export function openStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      color TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS columns (
      id TEXT PRIMARY KEY,
      projectId TEXT NOT NULL REFERENCES projects(id),
      name TEXT NOT NULL,
      position INTEGER NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      isPlanning INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      columnId TEXT NOT NULL REFERENCES columns(id),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL,
      archivedAt INTEGER,
      createdAt INTEGER,
      updatedAt INTEGER,
      tags TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      taskId TEXT NOT NULL REFERENCES tasks(id),
      filename TEXT NOT NULL,
      storedName TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      caption TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS pending_file_deletions (
      storedName TEXT PRIMARY KEY
    );

    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      projectId TEXT NOT NULL REFERENCES projects(id),
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      excerpt TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS note_attachments (
      id TEXT PRIMARY KEY,
      noteId TEXT NOT NULL REFERENCES notes(id),
      filename TEXT NOT NULL,
      storedName TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_agents (
      projectId TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      provider TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY,
      taskId TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      codeDirectory TEXT NOT NULL,
      state TEXT NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      workspace TEXT,
      createdAt INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS columns_by_project ON columns(projectId, position);
    CREATE INDEX IF NOT EXISTS tasks_by_column ON tasks(columnId, position);
    CREATE INDEX IF NOT EXISTS notes_by_project ON notes(projectId, updatedAt);
    CREATE INDEX IF NOT EXISTS note_attachments_by_note ON note_attachments(noteId);
  `);

  const all = (sql, ...parameters) => db.prepare(sql).all(...parameters);
  const get = (sql, ...parameters) => db.prepare(sql).get(...parameters);
  const run = (sql, ...parameters) => db.prepare(sql).run(...parameters);

  function requireRow(table, id, message) {
    const row = get(`SELECT * FROM ${table} WHERE id = ?`, id);
    if (!row) throw new RequestError(404, message);
    return row;
  }

  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const fileDirectory = filename === ':memory:' ? null : join(dirname(filename), 'attachments');
  const planning = createPlanning({db,run,get,all,transaction,RequestError,project,insertTask});
  const reviews = createReviews({ db,run,get,all,transaction,RequestError,task,project,column,attachments,
    taskDetails,resolveTask,insertTask,touchTask,checkVersion,fileDirectory });

  transaction(() => {
    if (!all('PRAGMA table_info(columns)').some(({ name }) => name === 'isPlanning')) {
      db.exec('ALTER TABLE columns ADD COLUMN isPlanning INTEGER NOT NULL DEFAULT 0');
      for (const { id } of all('SELECT id FROM projects')) {
        const existing = all('SELECT id, name, position FROM columns WHERE projectId = ? AND done = 0 ORDER BY position', id)
          .find(({ name }) => ['планирование', 'отложено'].includes(name.toLocaleLowerCase('ru-RU')));
        if (existing) {
          run('UPDATE columns SET position = position + 1 WHERE projectId = ? AND position < ?', id, existing.position);
          run('UPDATE columns SET position = 0, isPlanning = 1 WHERE id = ?', existing.id);
        } else {
          run('UPDATE columns SET position = position + 1 WHERE projectId = ?', id);
          insertPlanningColumn(id);
        }
      }
    }
    const taskColumns = new Set(all('PRAGMA table_info(tasks)').map(({ name }) => name));
    if (!taskColumns.has('archivedAt')) {
      db.exec('ALTER TABLE tasks ADD COLUMN archivedAt INTEGER');
    }
    if (!taskColumns.has('createdAt')) db.exec('ALTER TABLE tasks ADD COLUMN createdAt INTEGER');
    if (!taskColumns.has('updatedAt')) db.exec('ALTER TABLE tasks ADD COLUMN updatedAt INTEGER');
    if (!taskColumns.has('tags')) db.exec("ALTER TABLE tasks ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
    const projectColumns = new Set(all('PRAGMA table_info(projects)').map(({ name }) => name));
    if (!projectColumns.has('codeDirectory')) db.exec('ALTER TABLE projects ADD COLUMN codeDirectory TEXT');
    if (!projectColumns.has('designFile')) db.exec('ALTER TABLE projects ADD COLUMN designFile TEXT');
    if (all('PRAGMA table_info(project_agents)').some(({ name }) => name === 'codeDirectory')) {
      db.exec(`
        UPDATE projects SET codeDirectory = (SELECT codeDirectory FROM project_agents WHERE projectId = projects.id)
        WHERE id IN (SELECT projectId FROM project_agents);
        ALTER TABLE project_agents DROP COLUMN codeDirectory;
      `);
    }
    migrateWork(db, all, get, run);
    if (!projectColumns.has('reviewers')) db.exec("ALTER TABLE projects ADD COLUMN reviewers TEXT NOT NULL DEFAULT '[]'");
    if (!taskColumns.has('figTask')) db.exec("ALTER TABLE tasks ADD COLUMN figTask TEXT NOT NULL DEFAULT ''");
    migrateFiles(db,all,run,fileDirectory);
    if (!projectColumns.has('attachmentDirectories')) {
      db.exec("ALTER TABLE projects ADD COLUMN attachmentDirectories TEXT NOT NULL DEFAULT '[]'");
    }
    if (!projectColumns.has('heavyLock')) db.exec('ALTER TABLE projects ADD COLUMN heavyLock TEXT');
    if (!projectColumns.has('pausedUntil')) db.exec('ALTER TABLE projects ADD COLUMN pausedUntil TEXT');
    if (!projectColumns.has('autoArchiveDays')) db.exec('ALTER TABLE projects ADD COLUMN autoArchiveDays INTEGER');
    reviews.migrate();
    planning.migrate();
    if (!all('PRAGMA table_info(agent_runs)').some((row) => row.name === 'session')) {
      db.exec('ALTER TABLE agent_runs ADD COLUMN session TEXT');
    }
    // Already running v1 MCP processes have no session field or version checks.
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS protect_legacy_claim BEFORE INSERT ON agent_runs
      WHEN NEW.provider='mcp' AND NEW.session IS NULL AND EXISTS (
        SELECT 1 FROM tasks t JOIN columns c ON c.id=t.columnId JOIN projects p ON p.id=c.projectId
        WHERE t.id=NEW.taskId AND (t.assignee<>'' OR t.state<>'free' OR
          p.pausedUntil>date('now','localtime') OR t.notBefore>date('now','localtime'))
      ) BEGIN
        SELECT RAISE(ABORT, 'Карточка недоступна. Переподключите MCP.');
      END;
      -- Already-open MCP v2 processes do not check assignee on direct claims.
      CREATE TRIGGER IF NOT EXISTS protect_assigned_claim BEFORE INSERT ON agent_runs
      WHEN NEW.provider='mcp' AND NEW.session IS NOT NULL AND EXISTS (
        SELECT 1 FROM tasks WHERE id=NEW.taskId AND assignee<>'' AND assignee<>NEW.session
      ) BEGIN
        SELECT RAISE(ABORT, 'Карточка назначена другой сессии.');
      END;
      -- Use the same readiness rule on the board and when taking a task, including older clients.
      CREATE VIEW IF NOT EXISTS ready_waits AS
        SELECT t.id FROM tasks t
        WHERE t.state='waiting' AND CASE json_extract(t.wait, '$.type')
          WHEN 'date' THEN date(json_extract(t.wait, '$.target'))<=date('now','localtime')
          WHEN 'task' THEN EXISTS (
            SELECT 1 FROM tasks dep JOIN columns c ON c.id=dep.columnId
            WHERE dep.number=json_extract(t.wait, '$.target') AND c.done=1
          )
          WHEN 'release' THEN EXISTS (
            SELECT 1 FROM tasks dep JOIN task_reviews r ON r.taskId=dep.id
            WHERE dep.number=json_extract(t.wait, '$.target') AND r.installed=1
          )
          ELSE 0 END;
      CREATE TRIGGER IF NOT EXISTS protect_waiting_claim BEFORE INSERT ON agent_runs
      WHEN NEW.provider='mcp' AND EXISTS (
        SELECT 1 FROM tasks t WHERE t.id=NEW.taskId AND t.state='waiting'
          AND NOT EXISTS (SELECT 1 FROM ready_waits WHERE id=t.id)
      ) BEGIN
        SELECT RAISE(ABORT, 'Условие ожидания ещё не выполнено.');
      END;
      -- HTTP, background workers and open stdio clients all move tasks via columnId.
      CREATE TRIGGER IF NOT EXISTS free_on_handoff AFTER UPDATE OF columnId ON tasks
      WHEN OLD.columnId<>NEW.columnId AND NEW.state<>'free' AND EXISTS (
        SELECT 1 FROM columns WHERE id=NEW.columnId AND (done=1 OR name IN ('На проверке','Готово'))
      ) BEGIN
        UPDATE tasks SET state='free', wait=NULL, stateSince=CAST(unixepoch('subsec')*1000 AS INTEGER)
        WHERE id=NEW.id;
      END;
      CREATE TRIGGER IF NOT EXISTS legacy_version AFTER UPDATE OF updatedAt ON tasks
      WHEN NEW.version=OLD.version AND NEW.updatedAt IS NOT OLD.updatedAt BEGIN
        UPDATE tasks SET version=version+1 WHERE id=NEW.id;
        INSERT INTO task_history (id,taskId,createdAt,action)
        VALUES (lower(hex(randomblob(16))),NEW.id,NEW.updatedAt,'Изменено предыдущей версией приложения');
      END;
    `);
  });

  function project(id) {
    return projectData(requireRow('projects', id, 'Проект не найден.'));
  }

  function projectData(row) {
    return { ...row, reviewers: JSON.parse(row.reviewers), attachmentDirectories: JSON.parse(row.attachmentDirectories) };
  }

  function setPlanningOptions(id, input) {
    const previous = project(id);
    const schema = z.object({
      heavyLock:z.string().trim().max(4096).regex(/^\/.*\/heavy\.lock$/).nullable(),
      pausedUntil:z.iso.date().nullable(),
      autoArchiveDays:z.int().min(1).max(36500).nullable(),
    }).partial();
    const supplied = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
    const fields = {...previous,...parse(schema,supplied)};
    run('UPDATE projects SET heavyLock=?,pausedUntil=?,autoArchiveDays=? WHERE id=?',
      fields.heavyLock,fields.pausedUntil,fields.autoArchiveDays,id);
  }

  function setAttachmentDirectories(id, folders) {
    if (folders === undefined) return;
    const paths = parse(z.array(z.string().min(1)), folders);
    run('UPDATE projects SET attachmentDirectories=? WHERE id=?', JSON.stringify(paths), id);
  }

  function setReviewers(id, names) {
    if (names === undefined) return;
    const list = parse(z.array(z.string().trim().min(1).max(100)).max(100),names);
    run('UPDATE projects SET reviewers=? WHERE id=?',JSON.stringify([...new Set(list)]),id);
  }

  function projectAgent(id) {
    return get(`
      SELECT a.provider, p.codeDirectory FROM project_agents a JOIN projects p ON p.id = a.projectId WHERE p.id = ?
    `, id) ?? null;
  }

  function projectDetails(id) {
    return { ...project(id), agent: projectAgent(id) };
  }

  function updateProjectSettings(id, codeDirectory, agent) {
    const previousDirectory = project(id).codeDirectory;
    const previousProvider = projectAgent(id)?.provider ?? null;
    const directory = codeDirectory === undefined ? previousDirectory : codeDirectory;
    const provider = agent === undefined ? previousProvider : agent?.provider ?? null;
    if (provider && !directory) throw new RequestError(400, 'Укажите папку проекта для автозапуска.');
    if (previousDirectory === directory && previousProvider === provider) return;
    const cancelled = all(`
      UPDATE agent_runs SET state = 'cancelled', message = 'Настройки исполнителя изменились.'
      WHERE state = 'queued' AND taskId IN (
        SELECT t.id FROM tasks t JOIN columns c ON c.id = t.columnId WHERE c.projectId = ?
      )
      RETURNING taskId
    `, id);
    for (const { taskId } of cancelled) touchTask(taskId);
    run('UPDATE projects SET codeDirectory = ? WHERE id = ?', directory, id);
    if (provider) {
      run(`
        INSERT INTO project_agents (projectId, provider) VALUES (?, ?)
        ON CONFLICT(projectId) DO UPDATE SET provider = excluded.provider
      `, id, provider);
    } else {
      run('DELETE FROM project_agents WHERE projectId = ?', id);
    }
  }

  function column(id) {
    return requireRow('columns', id, 'Колонка не найдена.');
  }

  function insertPlanningColumn(projectId) {
    run("INSERT INTO columns (id, projectId, name, position, done, isPlanning) VALUES (?, ?, 'Планирование', 0, 0, 1)",
      randomUUID(), projectId);
  }

  function task(id) {
    return requireRow('tasks', id, 'Задача не найдена.');
  }

  function activeTask(id) {
    const selected = task(id);
    if (selected.archivedAt !== null) throw new RequestError(409, 'Сначала восстановите задачу из архива.');
    return selected;
  }

  function attachment(id) {
    return requireRow('task_files', id, 'Файл не найден.');
  }

  function attachmentForEdit(id) {
    const selected = attachment(id);
    activeTask(selected.taskId);
    return selected;
  }

  function attachments(taskId) {
    return all('SELECT * FROM task_files WHERE taskId = ? ORDER BY rowid', taskId);
  }

  function publicAttachment({ storedName, ...details }) {
    return 'private' in details ? {...details,private:Boolean(details.private)} : details;
  }

  function sharedFiles(id) {
    return attachments(id).filter((file) => !file.private);
  }


  const instance = randomUUID();
  function revision() {
    const { data_version } = get('PRAGMA data_version');
    return [instance, data_version, get('SELECT total_changes() n').n, Math.floor(Date.now() / 60000)].join('/');
  }

  function resolveTask(ref, projectId) {
    const matches = all(`SELECT t.id FROM tasks t JOIN columns c ON c.id=t.columnId
      WHERE (t.id=? OR t.number=? OR (length(?)=8 AND substr(t.id,1,8)=?)) AND (? IS NULL OR c.projectId=?) LIMIT 2`,
      ref, ref.toUpperCase(), ref, ref.toLowerCase(), projectId ?? null, projectId ?? null);
    if (matches.length > 1) throw new RequestError(409, 'Совпало несколько карточек. Укажите полный номер или id.');
    if (!matches.length) throw new RequestError(404, 'Задача не найдена.');
    return matches[0].id;
  }

  function waitReady(id) {
    return Boolean(get('SELECT 1 FROM ready_waits WHERE id=?', id));
  }

  function withTaskTags({ tags, wait, ...details }) {
    const waiting = wait ? JSON.parse(wait) : null;
    const ready = Boolean(waiting) && waitReady(details.id);
    return { ...details, tags: JSON.parse(tags), wait: waiting, ready, ownerPending: waiting?.type === 'owner' || reviews.ownerPending(details.id) };
  }

  function taskDetails(id) {
    const selected = task(id);
    const agentRun = get('SELECT id, provider, state, message, workspace FROM agent_runs WHERE taskId = ?', id) ?? null;
    const entries = all('SELECT * FROM entries WHERE taskId=? ORDER BY rowid DESC', id);
    const history = all('SELECT * FROM task_history WHERE taskId=? ORDER BY rowid DESC', id);
    return { ...withTaskTags(selected), projectId: column(selected.columnId).projectId,
      attachments: attachments(id).map(publicAttachment), agentRun, entries, history, review:reviews.read(id), idea:planning.ideaForTask(id) };
  }

  function checkVersion(id, version) {
    if (version !== undefined && task(id).version !== version) {
      const error = new RequestError(409, 'Карточку уже изменили. Сверьте изменения перед сохранением.');
      error.task = taskDetails(id);
      throw error;
    }
  }

  function touchTask(id, author, action = 'Изменился запуск агента', previousDescription = null) {
    run('UPDATE tasks SET version=version+1, updatedAt=max(coalesce(updatedAt, 0)+1, ?) WHERE id=?', Date.now(), id);
    historyRow(run, id, author, action, previousDescription);
  }

  function parse(schema, data) {
    const result = schema.safeParse(data);
    if (!result.success) throw new RequestError(400, 'Проверьте поле «' + (result.error.issues[0].path.join('.') || 'данные') + '».');
    return result.data;
  }

  function writeWork(id, current, fields, projectId) {
    const { assignee=current.assignee, state=current.state, now=current.now, next=current.next } = fields;
    const wait = state === 'waiting' ? (fields.wait === undefined ? JSON.parse(current.wait) : fields.wait) : null;
    if (wait?.type === 'task' || wait?.type === 'release') {
      const ref = resolveTask(wait.target, projectId);
      if (ref === id) throw new RequestError(400, 'Задача не может ждать себя.');
      wait.target = task(ref).number;
    }
    if (wait?.type === 'date' && !z.iso.date().safeParse(wait.target).success) {
      throw new RequestError(400, 'Укажите дату ожидания.');
    }
    const waiting = wait ? JSON.stringify(wait) : null;
    const previous = JSON.parse(current.wait);
    const stateChanged = state !== current.state || wait?.target !== previous?.target || wait?.type !== previous?.type;
    const changed = [];
    const {priority=current.priority,notBefore=current.notBefore} = fields;
    if (priority !== current.priority || notBefore !== current.notBefore) {
      run('UPDATE tasks SET priority=?,notBefore=? WHERE id=?',priority,notBefore,id);
      changed.push('Изменены срочность или дата начала');
    }
    if (assignee !== current.assignee) changed.push('Исполнитель — ' + (assignee || 'не назначен'));
    if (state !== current.state || waiting !== current.wait) {
      changed.push(({free:'Свободна',doing:'Делаю',waiting:'Жду'})[state] + (wait?.target ? ' · ' + wait.target : ''));
    }
    if (now !== current.now) changed.push('Сейчас — ' + (now || 'очищено'));
    if (next !== current.next) changed.push('Дальше — ' + (next || 'очищено'));
    if (changed.length) {
      run('UPDATE tasks SET assignee=?, state=?, now=?, next=?, wait=?, stateSince=? WHERE id=?',
        assignee, state, now, next, waiting, stateChanged || assignee !== current.assignee ? Date.now() : current.stateSince, id);
    }
    return changed;
  }

  function insertTask(columnId, input, files = []) {
    const fields = parse(taskSchema.required({title:true}), input);
    const {title, description='', tags=[], author} = fields;
    const destination = column(columnId);
    const id = randomUUID();
    const now = Date.now();
    run(`INSERT INTO tasks (id,columnId,title,description,position,createdAt,updatedAt,tags,number)
         VALUES (?,?,?,?,?,?,?,?,?)`, id, columnId, title, description, nextTaskPosition(columnId), now, now,
      JSON.stringify(tags), nextNumber(destination.projectId, get));
    if (destination.done) run('UPDATE tasks SET doneSince=? WHERE id=?',now,id);
    writeWork(id, task(id), fields, destination.projectId);
    insertAttachments(id, files,fields.privateFiles);
    if (fields.figTask) run('UPDATE tasks SET figTask=? WHERE id=?',fields.figTask,id);
    if (fields.review) reviews.update(id,fields.review,author);
    historyRow(run, id, author, 'Создана в «' + destination.name + '»');
    if (isTodoColumn(destination)) enqueueAgentRun(id, destination.projectId, now);
    return taskDetails(id);
  }

  function board(id, filters = {}) {
    const stamp = revision();
    const selected = projectDetails(id);
    const columns = all('SELECT * FROM columns WHERE projectId = ? ORDER BY position', id);
    const tags = new Set();
    const assignees = new Set();
    for (const current of columns) {
      const items = all(`
        SELECT t.id,t.title,t.columnId,t.createdAt,t.updatedAt,t.tags,t.version,t.number,t.assignee,
          t.priority,t.notBefore,t.figTask,t.state,t.stateSince,t.now,t.next,t.wait,j.state AS agentState,
          (SELECT count(*) FROM task_files a WHERE a.taskId=t.id) AS attachmentCount,
          (SELECT a.id FROM task_files a WHERE a.taskId=t.id AND a.mime LIKE 'image/%' ORDER BY a.rowid LIMIT 1) AS photoId
        FROM tasks t LEFT JOIN agent_runs j ON j.taskId=t.id
        WHERE t.columnId=? AND t.archivedAt IS NULL ORDER BY t.position`, current.id);
      const limit = current.done && filters.doneLimit ? Math.max(1, Number(filters.doneLimit) || 40) : Infinity;
      current.tasks = [];
      current.total = 0;
      for (const row of items) {
        if (row.assignee) assignees.add(row.assignee);
        const item = withTaskTags(row);
        item.tags.forEach((tag) => tags.add(tag));
        if (!filtersMatch(item, filters)) continue;
        if (current.total++ < limit) current.tasks.push(item);
      }
    }
    return {project:selected, columns, revision:stamp, tags:[...tags].sort(), assignees:[...assignees].sort()};
  }

  function changeLog(current, columnId) {
    return columnId === current.columnId ? 'Изменён порядок' :
      'Перенесена из «' + column(current.columnId).name + '» в «' + column(columnId).name + '»';
  }

  function rewriteOrder(columnId, taskIds) {
    const update = db.prepare('UPDATE tasks SET columnId = ?, position = ? WHERE id = ?');
    for (const [position, id] of taskIds.entries()) update.run(columnId, position, id);
  }

  function nextTaskPosition(columnId) {
    return get(`
      SELECT coalesce(max(position), -1) + 1 AS position
      FROM tasks WHERE columnId = ? AND archivedAt IS NULL
    `, columnId).position;
  }

  function move(current, columnId, beforeId) {
    const id = current.id;
    const source = column(current.columnId);
    const target = column(columnId);
    if (source.projectId !== target.projectId) {
      throw new RequestError(400, 'Выберите колонку этого проекта.');
    }
    if (beforeId === id && source.id === target.id) return false;

    const targetOrder = all('SELECT id FROM tasks WHERE columnId = ? AND archivedAt IS NULL AND id <> ? ORDER BY position', target.id, id)
      .map(({ id: taskId }) => taskId);
    const index = beforeId === null ? targetOrder.length : targetOrder.indexOf(beforeId);
    if (index < 0) throw new RequestError(409, 'Доска изменилась. Повторите перемещение.');

    targetOrder.splice(index, 0, id);
    rewriteOrder(target.id, targetOrder);
    if (source.id !== target.id) {
      const sourceOrder = all('SELECT id FROM tasks WHERE columnId = ? AND archivedAt IS NULL ORDER BY position', source.id)
        .map(({ id: taskId }) => taskId);
      rewriteOrder(source.id, sourceOrder);
      run('UPDATE tasks SET doneSince=? WHERE id=?',target.done ? Date.now() : null,id);
      if (!isTodoColumn(target)) cancelQueuedRun(id);
      else if (source.isPlanning) enqueueAgentRun(id, target.projectId);
    }
    return source.id !== target.id || current.position !== index;
  }

  function cancelQueuedRun(id) {
    run("UPDATE agent_runs SET state = 'cancelled', message = 'Карточка убрана из очереди.' WHERE taskId = ? AND state = 'queued'", id);
  }

  function isTodoColumn(selected) {
    return !selected.isPlanning && selected.name === 'К выполнению';
  }

  function enqueueAgentRun(taskId, projectId, now = Date.now()) {
    const agent = projectAgent(projectId);
    if (!agent) return;
    run(`
      INSERT INTO agent_runs (id, taskId, provider, codeDirectory, state, createdAt)
      VALUES (?, ?, ?, ?, 'queued', ?)
      ON CONFLICT(taskId) DO UPDATE SET id = excluded.id, provider = excluded.provider, codeDirectory = excluded.codeDirectory,
        state = excluded.state, createdAt = excluded.createdAt, message = '', workspace = NULL
      WHERE agent_runs.state = 'cancelled'
    `, randomUUID(), taskId, agent.provider, agent.codeDirectory, now);
  }

  function insertAttachments(taskId, files, restricted = []) {
    if (restricted.some((i) => !files[i])) throw new RequestError(400,'Проверьте список закрытых файлов.');
    if (!files.length) return;
    reviews.filesChanged(taskId);
    const insert = db.prepare(`
      INSERT INTO task_files (id, taskId, filename, storedName, mime, size, sha256, private, caption)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const [index,file] of files.entries()) {
      insert.run(randomUUID(),taskId,file.filename,file.storedName,file.mime,file.size,
        file.sha256 ?? null, Number(Boolean(file.private || restricted.includes(index))), file.caption ?? '');
    }
  }

  function queueFileDeletions(files) {
    const insert = db.prepare('INSERT OR IGNORE INTO pending_file_deletions (storedName) VALUES (?)');
    for (const { storedName } of files) insert.run(storedName);
  }

  function note(projectId, id) {
    const selected = get('SELECT * FROM notes WHERE id = ? AND projectId = ?', id, projectId);
    if (!selected) throw new RequestError(404, 'Заметка не найдена.');
    return selected;
  }

  function noteAttachments(id) {
    return all('SELECT * FROM note_attachments WHERE noteId = ? ORDER BY rowid', id);
  }

  function noteDetails(projectId, id) {
    const selected = note(projectId, id);
    return { ...selected, content: JSON.parse(selected.content), attachments: noteAttachments(id).map(publicAttachment) };
  }

  function projectNotes(projectId) {
    return all('SELECT * FROM notes WHERE projectId = ? ORDER BY updatedAt DESC, rowid DESC', projectId)
      .map((note) => ({ ...note, content: JSON.parse(note.content), attachments: noteAttachments(note.id) }));
  }

  function mcpProject(id) {
    const selected = project(id);
    if (!selected.codeDirectory) throw new RequestError(403, 'Сначала укажите папку проекта в настройках доски.');
    return selected;
  }

  function mcpTask(projectId, taskId) {
    const selected = activeTask(taskId);
    if (column(selected.columnId).projectId !== projectId) throw new RequestError(404, 'Карточка в этом проекте не найдена.');
    return selected;
  }

  function namedColumn(projectId, name) {
    return get('SELECT id FROM columns WHERE projectId = ? AND name = ? AND isPlanning = 0 ORDER BY position LIMIT 1', projectId, name);
  }

  function mcpContext(projectId, taskId) {
    const selected = mcpProject(projectId);
    const current = mcpTask(projectId, taskId);
    return {
      project: selected,
      task: { ...taskDetails(taskId), column: column(current.columnId).name, attachments: sharedFiles(taskId) },
      notes: all('SELECT id, title FROM notes WHERE projectId=? ORDER BY updatedAt DESC, rowid DESC', projectId),
    };
  }

  return {
    close: () => db.close(),
    planning,
    autoArchive(now = Date.now()) {
      return transaction(() => {
        const due = all(`SELECT t.id FROM tasks t JOIN columns c ON c.id=t.columnId JOIN projects p ON p.id=c.projectId
          LEFT JOIN agent_runs a ON a.taskId=t.id
          WHERE c.done=1 AND p.autoArchiveDays>0 AND t.archivedAt IS NULL
            AND t.doneSince<=?-p.autoArchiveDays*86400000 AND t.state='free'
            AND coalesce(a.state,'') NOT IN ('queued','running')
            AND NOT EXISTS (SELECT 1 FROM task_reviews r WHERE r.taskId=t.id AND r.pending=1)`,now);
        for (const {id} of due) {
          run('UPDATE tasks SET archivedAt=? WHERE id=?',now,id);
          touchTask(id, 'AI Task Manager','Автоматически перенесена в архив');
        }
        return due.length;
      });
    },
    project,
    projects: () => all(`
      SELECT p.*, count(t.id) AS total, coalesce(sum(CASE WHEN t.id IS NOT NULL THEN c.done ELSE 0 END), 0) AS completed
        FROM projects p
        LEFT JOIN columns c ON c.projectId = p.id
        LEFT JOIN tasks t ON t.columnId = c.id AND t.archivedAt IS NULL
        GROUP BY p.id ORDER BY p.createdAt DESC, p.rowid DESC
    `).map(projectData),

    createProject({ name, description, color, designFile = null, codeDirectory, agent, reviewers, attachmentDirectories, ...planningOptions }) {
      return transaction(() => {
        const id = randomUUID();
        run('INSERT INTO projects (id, name, description, color, createdAt, designFile) VALUES (?, ?, ?, ?, ?, ?)',
          id, name, description, color, Date.now(), designFile);
        assignPrefix(id, name, get, run);
        insertPlanningColumn(id);
        const insertColumn = db.prepare('INSERT INTO columns (id, projectId, name, position, done) VALUES (?, ?, ?, ?, ?)');
        for (const [position, [columnName, done]] of defaultColumns.entries()) {
          insertColumn.run(randomUUID(), id, columnName, position + 1, done);
        }
        updateProjectSettings(id, codeDirectory, agent);
        setReviewers(id,reviewers);
        setAttachmentDirectories(id,attachmentDirectories);
        setPlanningOptions(id,planningOptions);
        return projectDetails(id);
      });
    },

    editProject(id, { name, description, color, designFile, codeDirectory, agent, reviewers, attachmentDirectories, ...planningOptions }) {
      return transaction(() => {
        const previous = project(id);
        run('UPDATE projects SET name = ?, description = ?, color = ?, designFile = ? WHERE id = ?',
          name, description, color, designFile === undefined ? previous.designFile : designFile, id);
        updateProjectSettings(id, codeDirectory, agent);
        setReviewers(id,reviewers);
        setAttachmentDirectories(id,attachmentDirectories);
        setPlanningOptions(id,planningOptions);
        return projectDetails(id);
      });
    },

    removeProject(id) {
      transaction(() => {
        const files = all(`
          DELETE FROM task_files WHERE taskId IN (
            SELECT t.id FROM tasks t JOIN columns c ON t.columnId = c.id WHERE c.projectId = ?
          )
          RETURNING storedName
        `, id);
        queueFileDeletions(files);
        queueFileDeletions(all(`
          DELETE FROM note_attachments WHERE noteId IN (SELECT id FROM notes WHERE projectId = ?)
          RETURNING storedName
        `, id));
        run('DELETE FROM notes WHERE projectId = ?', id);
        run('DELETE FROM tasks WHERE columnId IN (SELECT id FROM columns WHERE projectId = ?)', id);
        run('DELETE FROM columns WHERE projectId = ?', id);
        run('DELETE FROM projects WHERE id = ?', id);
      });
    },

    notes(projectId) {
      project(projectId);
      return all(`
        SELECT id, title, excerpt, updatedAt FROM notes WHERE projectId = ?
        ORDER BY updatedAt DESC, rowid DESC
      `, projectId);
    },

    noteDetails,

    saveNote(projectId, id, fields, files, creating) {
      return transaction(() => {
        if (creating) {
          project(projectId);
          const existing = get('SELECT projectId FROM notes WHERE id = ?', id);
          if (existing) {
            if (existing.projectId !== projectId) throw new RequestError(409, 'Заметка с таким идентификатором уже есть.');
            queueFileDeletions(files);
            return noteDetails(projectId, id);
          }
        } else {
          note(projectId, id);
        }

        const previousFiles = new Map(noteAttachments(id).map((file) => [file.id, file]));
        const incomingFiles = new Map(files.map((file) => [file.id, file]));
        const { title, content, excerpt, referencedFiles } = fields;
        for (const id of referencedFiles) {
          if (!previousFiles.has(id) && !incomingFiles.has(id)) {
            throw new RequestError(400, 'В заметке есть недоступное вложение.');
          }
        }
        for (const file of files) {
          if (!referencedFiles.has(file.id)) throw new RequestError(400, 'Вложение должно быть вставлено в заметку.');
          if (!previousFiles.has(file.id) && get('SELECT id FROM note_attachments WHERE id = ?', file.id)) {
            throw new RequestError(409, 'Вложение уже есть в другой заметке.');
          }
        }

        if (creating) {
          run('INSERT INTO notes (id, projectId, title, content, excerpt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
            id, projectId, title, content, excerpt, Date.now());
        } else {
          run('UPDATE notes SET title = ?, content = ?, excerpt = ?, updatedAt = ? WHERE id = ?',
            title, content, excerpt, Date.now(), id);
        }
        const insert = db.prepare(`
          INSERT INTO note_attachments (id, noteId, filename, storedName, mime, size) VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const file of files) {
          if (previousFiles.has(file.id)) queueFileDeletions([file]);
          else insert.run(file.id, id, file.filename, file.storedName, file.mime, file.size);
        }
        for (const file of previousFiles.values()) {
          if (!referencedFiles.has(file.id)) {
            queueFileDeletions([file]);
            run('DELETE FROM note_attachments WHERE id = ?', file.id);
          }
        }
        return noteDetails(projectId, id);
      });
    },

    removeNote(projectId, id) {
      transaction(() => {
        const existing = get('SELECT id FROM notes WHERE id = ? AND projectId = ?', id, projectId);
        if (!existing) return;
        queueFileDeletions(all('DELETE FROM note_attachments WHERE noteId = ? RETURNING storedName', id));
        run('DELETE FROM notes WHERE id = ?', id);
      });
    },

    noteAttachment: (id) => requireRow('note_attachments', id, 'Файл не найден.'),

    board,
    revision,
    search: (id, filters) => searchCards(board(id).columns.flatMap((c) => c.tasks), filters, get, all),

    archivedTasks(projectId) {
      project(projectId);
      return all(`
        SELECT t.id, t.number, t.title, t.archivedAt, c.name AS columnName
        FROM tasks t JOIN columns c ON c.id = t.columnId
        WHERE c.projectId = ? AND t.archivedAt IS NOT NULL
        ORDER BY t.archivedAt DESC, t.rowid DESC
      `, projectId);
    },

    createColumn(projectId, name) {
      return transaction(() => {
        project(projectId);
        const id = randomUUID();
        const { position } = get('SELECT coalesce(max(position), -1) + 1 AS position FROM columns WHERE projectId = ?', projectId);
        run('INSERT INTO columns (id, projectId, name, position) VALUES (?, ?, ?, ?)', id, projectId, name, position);
        return column(id);
      });
    },

    editColumn(id, name) {
      return transaction(() => {
        column(id);
        run('UPDATE columns SET name = ? WHERE id = ?', name, id);
        if (name !== 'К выполнению') {
          const cancelled = all(`
            UPDATE agent_runs SET state = 'cancelled', message = 'Входная колонка переименована.'
            WHERE state = 'queued' AND taskId IN (SELECT id FROM tasks WHERE columnId = ?)
            RETURNING taskId
          `, id);
          for (const { taskId } of cancelled) touchTask(taskId);
        }
        return column(id);
      });
    },


    reviewAction: reviews.action,
    taskDetails(ref) {
      const id = resolveTask(ref);
      reviews.verify(id);
      return taskDetails(id);
    },
    resolveTask,
    createTask: (columnId, fields, files) => transaction(() => insertTask(columnId, fields, files)),

    editTask(id, input, files = []) {
      return transaction(() => {
        const fields = parse(taskSchema, input);
        checkVersion(id, fields.version);
        const current = activeTask(id);
        const {title=current.title, description=current.description, columnId=current.columnId, tags, author} = fields;
        const nextTags = tags === undefined ? current.tags : JSON.stringify(tags);
        const changed = writeWork(id, current, fields, column(current.columnId).projectId);
        if (columnId !== current.columnId) {
          move(current, columnId, null);
          changed.push(changeLog(current, columnId));
        }
        if (title !== current.title) changed.push('Название — ' + title);
        if (description !== current.description) changed.push('Обновлено описание');
        if (nextTags !== current.tags) changed.push('Теги — ' + (tags.join(', ') || 'очищены'));
        if (files.length) changed.push('Добавлены файлы (' + files.length + ')');
        run('UPDATE tasks SET title=?,description=?,tags=? WHERE id=?', title, description, nextTags, id);
        insertAttachments(id, files, fields.privateFiles);
        if (fields.figTask !== undefined && fields.figTask !== current.figTask) {
          run('UPDATE tasks SET figTask=? WHERE id=?',fields.figTask,id);
          reviews.filesChanged(id);
          changed.push('Изменена связь с макетом');
        }
        if (fields.review && reviews.update(id,fields.review,author)) changed.push('Обновлены данные проверки или выпуска');
        if (changed.length) touchTask(id, author, changed.join(' · '), description !== current.description ? current.description : null);
        return taskDetails(id);
      });
    },

    addEntry(id, body) {
      return transaction(() => {
        activeTask(id);
        const {text, author} = parse(entrySchema, body);
        run('INSERT INTO entries (id,taskId,text,author,createdAt) VALUES (?,?,?,?,?)', randomUUID(),id,text,author || null,Date.now());
        touchTask(id,author,'Добавлена запись');
        return taskDetails(id);
      });
    },

    markEntry(id, entryId, body) {
      return transaction(() => {
        activeTask(id);
        const {obsolete, author} = parse(z.object({obsolete:z.boolean(), author:authorSchema}), body);
        if (!run('UPDATE entries SET obsolete=? WHERE id=? AND taskId=?', +obsolete, entryId, id).changes) {
          throw new RequestError(404, 'Запись не найдена.');
        }
        touchTask(id,author,obsolete ? 'Запись отмечена устаревшей' : 'Запись снова актуальна');
        return taskDetails(id);
      });
    },

    moveTask(id, columnId, beforeId, body = {}) {
      return transaction(() => {
        const current = activeTask(id);
        checkVersion(id, body.version);
        if (move(current, columnId, beforeId)) touchTask(id, parse(authorSchema, body.author), changeLog(current,columnId));
        return taskDetails(id);
      });
    },

    setTaskArchived(id, archived, body = {}) {
      transaction(() => {
        const current = task(id);
        checkVersion(id, body.version);
        const author = parse(authorSchema, body.author);
        if (archived && current.archivedAt === null) {
          run('UPDATE tasks SET archivedAt = ? WHERE id = ?', Date.now(), id);
          cancelQueuedRun(id);
          touchTask(id, author, 'Перенесена в архив');
        }
        if (!archived && current.archivedAt !== null) {
          run('UPDATE tasks SET archivedAt = NULL, position = ? WHERE id = ?', nextTaskPosition(current.columnId), id);
          if (column(current.columnId).done) run('UPDATE tasks SET doneSince=? WHERE id=?',Date.now(),id);
          touchTask(id, author, 'Восстановлена из архива');
        }
      });
    },

    addAttachments(taskId, files, author, source) {
      return transaction(() => {
        if (source) {
          mcpTask(source.projectId,taskId);
          if (!attachmentSourceAllowed(mcpProject(source.projectId),source.file,source.dataDirectory)) {
            throw new RequestError(403,'Изменились разрешённые папки проекта.');
          }
        } else activeTask(taskId);
        insertAttachments(taskId, files);
        if (files.length) touchTask(taskId, author, 'Добавлены файлы (' + files.length + ')');
        return taskDetails(taskId);
      });
    },

    attachment,

    editAttachment(id, body) {
      return transaction(() => {
        const selected = attachmentForEdit(id);
        const fields = parse(z.object({caption:z.string().trim().max(500).optional(),
          private:z.boolean().optional(),author:authorSchema,version:z.int().optional()}),body);
        checkVersion(selected.taskId,fields.version);
        const caption = fields.caption ?? selected.caption;
        const privacy = Number(fields.private ?? selected.private);
        if (selected.caption !== caption || selected.private !== privacy) {
          run('UPDATE task_files SET caption=?,private=? WHERE id=?',caption,privacy,id);
          touchTask(selected.taskId, fields.author, selected.private !== privacy ? 'Изменена приватность файла' : 'Изменена подпись к файлу');
        }
        return taskDetails(selected.taskId);
      });
    },

    removeAttachment(id, body = {}) {
      transaction(() => {
        const selected = attachmentForEdit(id);
        checkVersion(selected.taskId,body.version);
        if (reviews.usesFile(selected.taskId,id)) throw new RequestError(409,'Сначала отвяжите снимок в «Готово, когда».');
        reviews.filesChanged(selected.taskId);
        queueFileDeletions([selected]);
        run('DELETE FROM task_files WHERE id = ?', id);
        touchTask(selected.taskId, parse(authorSchema,body.author), 'Удалено вложение');
      });
    },

    pendingFileDeletions: () => all('SELECT storedName FROM pending_file_deletions'),
    completeFileDeletion: (storedName) => run('DELETE FROM pending_file_deletions WHERE storedName = ?', storedName),

    exportTask(id) {
      return { ...task(id), attachments: sharedFiles(id) };
    },

    recoverAgentRuns() {
      transaction(() => {
        const interrupted = all(`
          UPDATE agent_runs SET state = 'failed', message = 'Запуск прерван перезапуском приложения.'
          WHERE state = 'running' AND provider <> 'mcp' RETURNING taskId
        `);
        for (const { taskId } of interrupted) touchTask(taskId);
      });
    },

    claimAgentRun() {
      return transaction(() => {
        const queued = get(`
          SELECT j.*, c.projectId FROM agent_runs j
          JOIN tasks t ON t.id = j.taskId JOIN columns c ON c.id = t.columnId
          JOIN project_agents pa ON pa.projectId = c.projectId
          JOIN projects p ON p.id = c.projectId
          WHERE j.state = 'queued' AND t.archivedAt IS NULL AND c.name = 'К выполнению' AND c.isPlanning = 0
            AND (t.notBefore IS NULL OR t.notBefore<=date('now','localtime'))
            AND (p.pausedUntil IS NULL OR p.pausedUntil<=date('now','localtime'))
            AND (t.state<>'waiting' OR EXISTS (SELECT 1 FROM ready_waits WHERE id=t.id))
            AND pa.provider = j.provider AND p.codeDirectory = j.codeDirectory
          ORDER BY j.createdAt, j.rowid LIMIT 1
        `);
        if (!queued) return;
        const selected = task(queued.taskId);
        const workingColumn = namedColumn(queued.projectId, 'В работе');
        run("UPDATE agent_runs SET state = 'running' WHERE id = ?", queued.id);
        if (workingColumn) move(selected, workingColumn.id, null);
        touchTask(queued.taskId);
        return { ...queued, runningColumn: workingColumn?.id ?? selected.columnId };
      });
    },

    agentContext(run) {
      const selected = task(run.taskId);
      return {
        task: { ...selected, attachments: sharedFiles(selected.id) },
        notes: projectNotes(run.projectId),
      };
    },

    recordAgentWorkspace(id, directory) {
      run("UPDATE agent_runs SET workspace = ? WHERE id = ? AND state = 'running'", directory, id);
    },

    finishAgentRun(job, state, message) {
      transaction(() => {
        const changed = run("UPDATE agent_runs SET state = ?, message = ? WHERE id = ? AND state = 'running'", state, message, job.id);
        if (!changed.changes) return;
        touchTask(job.taskId);
        if (state !== 'succeeded') return;
        const selected = task(job.taskId);
        const review = namedColumn(job.projectId, 'На проверке');
        if (review && selected.archivedAt === null && selected.columnId === job.runningColumn) move(selected, review.id, null);
      });
    },

    stopAgentRun(taskId) {
      return transaction(() => {
        const selected = task(taskId);
        const [stopped] = all(`
          UPDATE agent_runs SET state = 'cancelled',
            message = CASE WHEN provider = 'mcp' THEN 'Назначение снято пользователем.' ELSE 'Запуск остановлен пользователем.' END
          WHERE taskId = ? AND state IN ('queued', 'running') RETURNING id, provider
        `, taskId);
        if (stopped?.provider === 'mcp' && selected.archivedAt === null) {
          const current = column(selected.columnId);
          const todo = namedColumn(current.projectId, 'К выполнению');
          if (!current.isPlanning && current.name === 'В работе' && todo) move(selected, todo.id, null);
        }
        if (stopped?.provider === 'mcp' && selected.state === 'doing') writeWork(taskId, selected, {state:'free'}, column(selected.columnId).projectId);
        if (stopped) touchTask(taskId, null, 'Запуск остановлен');
        return stopped?.id;
      });
    },

    mcpProject,
    mcpColumn(projectId, ref) {
      mcpProject(projectId);
      const selected = ref
        ? get('SELECT id FROM columns WHERE projectId=? AND (id=? OR name=?) ORDER BY position LIMIT 1', projectId,ref,ref)
        : get('SELECT id FROM columns WHERE projectId=? AND isPlanning=1',projectId);
      if (!selected) throw new RequestError(404, 'Колонка не найдена.');
      return selected.id;
    },
    mcpProjects: () => all(`
      SELECT id, name, codeDirectory, pausedUntil, attachmentDirectories
      FROM projects WHERE codeDirectory IS NOT NULL ORDER BY name
    `).map((row) => ({ ...row, attachmentDirectories: JSON.parse(row.attachmentDirectories) })),

    mcpTasks(projectId, page = 1, pageSize = 20) {
      mcpProject(projectId);
      const { total } = get(`
        SELECT count(*) AS total FROM tasks t JOIN columns c ON c.id=t.columnId
        WHERE c.projectId=? AND t.archivedAt IS NULL
      `, projectId);
      const tasks = all(`
        SELECT t.id, t.number, t.title, t.assignee, t.state, t.tags, c.name AS column,
          ((p.pausedUntil IS NULL OR p.pausedUntil<=date('now','localtime'))
            AND (t.notBefore IS NULL OR t.notBefore<=date('now','localtime'))
            AND t.assignee='' AND t.state='free' AND c.name='К выполнению' AND c.isPlanning=0
            AND coalesce(j.state,'') NOT IN ('queued','running')) AS available
        FROM tasks t JOIN columns c ON c.id=t.columnId JOIN projects p ON p.id=c.projectId
        LEFT JOIN agent_runs j ON j.taskId=t.id
        WHERE c.projectId=? AND t.archivedAt IS NULL
        ORDER BY c.position, t.position, t.rowid LIMIT ? OFFSET ?
      `, projectId, pageSize, (page - 1) * pageSize).map(({ tags, available, title, ...item }) => ({
        ...item, title: title.length > 100 ? title.slice(0, 99) + '…' : title, tags: JSON.parse(tags), available: Boolean(available),
      }));
      return { tasks, total, page, pageSize, nextPage: page * pageSize < total ? page + 1 : null };
    },

    mcpNote(projectId, id) {
      mcpProject(projectId);
      const selected = note(projectId, id);
      return { id, title: selected.title, content: JSON.parse(selected.content), attachments: noteAttachments(id) };
    },

    mcpContext(projectId, taskId) {
      mcpProject(projectId);
      mcpTask(projectId,taskId);
      reviews.verify(taskId);
      return mcpContext(projectId,taskId);
    },

    mcpAttachment(projectId, taskId, id, kind) {
      mcpProject(projectId);
      mcpTask(projectId, taskId);
      const file = kind === 'task'
        ? get('SELECT * FROM task_files WHERE taskId = ? AND id = ? AND private=0', taskId, id)
        : get('SELECT a.* FROM note_attachments a JOIN notes n ON n.id = a.noteId WHERE n.projectId = ? AND a.id = ?', projectId, id);
      if (!file) throw new RequestError(404, 'Вложение не найдено.');
      return file;
    },

    claimMcpTask(projectId, taskId, session = '') {
      return transaction(() => {
        const selected = mcpProject(projectId);
        if (taskId) {
          const { assignee, state } = mcpTask(projectId, taskId);
          if (assignee && assignee !== session) {
            throw new RequestError(409, 'Карточка назначена другой сессии. Проверьте имя session и исполнителя.');
          }
          if (state === 'waiting' && !waitReady(taskId)) {
            throw new RequestError(409, 'Условие ожидания ещё не выполнено. Проверьте wait и ready через get_card.');
          }
        }
        const candidate = get(`
          SELECT t.* FROM tasks t JOIN columns c ON c.id = t.columnId JOIN projects p ON p.id=c.projectId LEFT JOIN agent_runs j ON j.taskId = t.id
          WHERE c.projectId = ? AND c.name = 'К выполнению' AND c.isPlanning = 0 AND t.archivedAt IS NULL
            AND (p.pausedUntil IS NULL OR p.pausedUntil<=date('now','localtime'))
            AND (t.notBefore IS NULL OR t.notBefore<=date('now','localtime'))
            AND coalesce(j.state, '') NOT IN ('queued', 'running') AND (t.id = ? OR (? IS NULL AND (t.assignee='' OR t.assignee=?) AND t.state='free'))
          ORDER BY c.position, t.position LIMIT 1
        `, projectId, taskId ?? null, taskId ?? null, session);
        if (!candidate && taskId) throw new RequestError(409, 'Карточка недоступна для ручного запуска.');
        if (!candidate) return null;
        const working = namedColumn(projectId, 'В работе');
        if (!working) throw new RequestError(409, 'На доске нужна колонка «В работе».');
        const claimId = randomUUID();
        run(`
          INSERT INTO agent_runs (id, taskId, provider, codeDirectory, state, createdAt, session)
          VALUES (?, ?, 'mcp', ?, 'running', ?, ?)
          ON CONFLICT(taskId) DO UPDATE SET id = excluded.id, provider = excluded.provider,
            codeDirectory = excluded.codeDirectory, state = excluded.state, createdAt = excluded.createdAt,
            session = excluded.session, message = '', workspace = NULL
        `, claimId, candidate.id, selected.codeDirectory, Date.now(), session);
        move(candidate, working.id, null);
        writeWork(candidate.id, candidate, {assignee: session || candidate.assignee, state:'doing'}, projectId);
        touchTask(candidate.id,session,changeLog(candidate, working.id));
        return { claimId, ...mcpContext(projectId, candidate.id) };
      });
    },

    recoverMcpClaim(projectId, taskId, session) {
      const claim = get(`
        SELECT j.id AS claimId FROM agent_runs j
        JOIN tasks t ON t.id=j.taskId JOIN columns c ON c.id=t.columnId
        JOIN projects p ON p.id=c.projectId
        WHERE p.id=? AND p.codeDirectory IS NOT NULL AND t.id=? AND t.archivedAt IS NULL
          AND j.provider='mcp' AND j.state='running' AND j.session=? AND j.session<>''
          AND t.assignee=j.session
      `, projectId, taskId, session);
      if (!claim) throw new RequestError(409, 'У этой сессии нет действующего назначения на карточку.');
      return {claimId:claim.claimId};
    },

    finishMcpTask(projectId, taskId, claimId, outcome, message) {
      return transaction(() => {
        mcpProject(projectId);
        const current = mcpTask(projectId, taskId);
        const job = get("SELECT * FROM agent_runs WHERE id = ? AND taskId = ? AND provider = 'mcp'", claimId, taskId);
        const state = outcome === 'review' ? 'succeeded' : 'cancelled';
        if (job?.state === state && job.message === message) return taskDetails(taskId);
        if (job?.state !== 'running') throw new RequestError(409, 'Назначение карточки больше не действует.');
        const currentColumn = column(current.columnId);
        if (!currentColumn.isPlanning && currentColumn.name === 'В работе') {
          const target = namedColumn(projectId, outcome === 'review' ? 'На проверке' : 'К выполнению');
          if (!target) throw new RequestError(409, 'На доске нет колонки для перевода задачи.');
          move(current, target.id, null);
        }
        run('UPDATE agent_runs SET state = ?, message = ? WHERE id = ?', state, message, claimId);
        if (current.state === 'doing') writeWork(taskId, current, {state:'free'}, projectId);
        touchTask(taskId, job.session, outcome === 'review' ? 'Передано на проверку' : 'Возвращено в очередь');
        return taskDetails(taskId);
      });
    },
  };
}
