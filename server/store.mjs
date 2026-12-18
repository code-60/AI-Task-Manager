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
    CREATE INDEX IF NOT EXISTS attachments_by_task ON attachments(taskId);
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
  });

  function project(id) {
    return requireRow('projects', id, 'Проект не найден.');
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
    return requireRow('attachments', id, 'Файл не найден.');
  }

  function attachmentForEdit(id) {
    const selected = attachment(id);
    activeTask(selected.taskId);
    return selected;
  }

  function attachments(taskId) {
    return all('SELECT * FROM attachments WHERE taskId = ? ORDER BY rowid', taskId);
  }

  function publicAttachment({ storedName, ...details }) {
    return details;
  }

  function withTaskTags({ tags, ...details }) {
    return { ...details, tags: JSON.parse(tags) };
  }

  function taskDetails(id) {
    const selected = task(id);
    const agentRun = get('SELECT id, provider, state, message, workspace FROM agent_runs WHERE taskId = ?', id) ?? null;
    return { ...withTaskTags(selected), attachments: attachments(id).map(publicAttachment), agentRun };
  }

  function touchTask(id) {
    run('UPDATE tasks SET updatedAt = max(coalesce(updatedAt, 0) + 1, ?) WHERE id = ?', Date.now(), id);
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

  function insertAttachments(taskId, files) {
    if (!files.length) return;
    const insert = db.prepare(`
      INSERT INTO attachments (id, taskId, filename, storedName, mime, size) VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const file of files) {
      insert.run(randomUUID(), taskId, file.filename, file.storedName, file.mime, file.size);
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
      task: { ...taskDetails(taskId), column: column(current.columnId).name, attachments: attachments(taskId) },
      notes: projectNotes(projectId),
    };
  }

  return {
    close: () => db.close(),
    project,
    projects: () => all(`
      SELECT p.*, count(t.id) AS total, coalesce(sum(CASE WHEN t.id IS NOT NULL THEN c.done ELSE 0 END), 0) AS completed
        FROM projects p
        LEFT JOIN columns c ON c.projectId = p.id
        LEFT JOIN tasks t ON t.columnId = c.id AND t.archivedAt IS NULL
        GROUP BY p.id ORDER BY p.createdAt DESC, p.rowid DESC
    `),

    createProject({ name, description, color, designFile = null, codeDirectory, agent }) {
      return transaction(() => {
        const id = randomUUID();
        run('INSERT INTO projects (id, name, description, color, createdAt, designFile) VALUES (?, ?, ?, ?, ?, ?)',
          id, name, description, color, Date.now(), designFile);
        insertPlanningColumn(id);
        const insertColumn = db.prepare('INSERT INTO columns (id, projectId, name, position, done) VALUES (?, ?, ?, ?, ?)');
        for (const [position, [columnName, done]] of defaultColumns.entries()) {
          insertColumn.run(randomUUID(), id, columnName, position + 1, done);
        }
        updateProjectSettings(id, codeDirectory, agent);
        return projectDetails(id);
      });
    },

    editProject(id, { name, description, color, designFile, codeDirectory, agent }) {
      return transaction(() => {
        const previous = project(id);
        run('UPDATE projects SET name = ?, description = ?, color = ?, designFile = ? WHERE id = ?',
          name, description, color, designFile === undefined ? previous.designFile : designFile, id);
        updateProjectSettings(id, codeDirectory, agent);
        return projectDetails(id);
      });
    },

    removeProject(id) {
      transaction(() => {
        const files = all(`
          DELETE FROM attachments WHERE taskId IN (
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

    board(id) {
      const selected = projectDetails(id);
      const columns = all('SELECT * FROM columns WHERE projectId = ? ORDER BY position', id);
      for (const current of columns) {
        current.tasks = all(`
          SELECT t.id, t.title, t.columnId, t.createdAt, t.updatedAt, t.tags, j.state AS agentState,
            (SELECT count(*) FROM attachments a WHERE a.taskId = t.id) AS attachmentCount,
            (SELECT a.id FROM attachments a WHERE a.taskId = t.id AND a.mime LIKE 'image/%'
              ORDER BY a.rowid LIMIT 1) AS photoId
          FROM tasks t LEFT JOIN agent_runs j ON j.taskId = t.id
          WHERE t.columnId = ? AND t.archivedAt IS NULL ORDER BY t.position
        `, current.id).map(withTaskTags);
      }
      return { project: selected, columns };
    },

    archivedTasks(projectId) {
      project(projectId);
      return all(`
        SELECT t.id, t.title, t.archivedAt, c.name AS columnName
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

    taskDetails,

    createTask(columnId, { title, description, tags = [] }, files) {
      return transaction(() => {
        const destination = column(columnId);
        const id = randomUUID();
        const now = Date.now();
        run('INSERT INTO tasks (id, columnId, title, description, position, createdAt, updatedAt, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          id, columnId, title, description, nextTaskPosition(columnId), now, now, JSON.stringify(tags));
        insertAttachments(id, files);
        if (isTodoColumn(destination)) enqueueAgentRun(id, destination.projectId, now);
        return taskDetails(id);
      });
    },

    editTask(id, { title, description, columnId, tags }, files) {
      return transaction(() => {
        const current = activeTask(id);
        const nextTags = tags === undefined ? current.tags : JSON.stringify(tags);
        const moved = Boolean(columnId && columnId !== current.columnId);
        if (moved) move(current, columnId, null);
        run('UPDATE tasks SET title = ?, description = ?, tags = ? WHERE id = ?', title, description, nextTags, id);
        insertAttachments(id, files);
        if (title !== current.title || description !== current.description || nextTags !== current.tags || moved || files.length) {
          touchTask(id);
        }
        return taskDetails(id);
      });
    },

    moveTask(id, columnId, beforeId) {
      return transaction(() => {
        if (move(activeTask(id), columnId, beforeId)) touchTask(id);
        return taskDetails(id);
      });
    },

    setTaskArchived(id, archived) {
      transaction(() => {
        const current = task(id);
        if (archived && current.archivedAt === null) {
          run('UPDATE tasks SET archivedAt = ? WHERE id = ?', Date.now(), id);
          cancelQueuedRun(id);
          touchTask(id);
        }
        if (!archived && current.archivedAt !== null) {
          run('UPDATE tasks SET archivedAt = NULL, position = ? WHERE id = ?', nextTaskPosition(current.columnId), id);
          touchTask(id);
        }
      });
    },

    addAttachments(taskId, files) {
      return transaction(() => {
        activeTask(taskId);
        insertAttachments(taskId, files);
        if (files.length) touchTask(taskId);
        return taskDetails(taskId);
      });
    },

    attachment,

    editAttachment(id, caption) {
      return transaction(() => {
        const selected = attachmentForEdit(id);
        if (selected.caption !== caption) {
          run('UPDATE attachments SET caption = ? WHERE id = ?', caption, id);
          touchTask(selected.taskId);
        }
        return taskDetails(selected.taskId);
      });
    },

    removeAttachment(id) {
      transaction(() => {
        const selected = attachmentForEdit(id);
        queueFileDeletions([selected]);
        run('DELETE FROM attachments WHERE id = ?', id);
        touchTask(selected.taskId);
      });
    },

    pendingFileDeletions: () => all('SELECT storedName FROM pending_file_deletions'),
    completeFileDeletion: (storedName) => run('DELETE FROM pending_file_deletions WHERE storedName = ?', storedName),

    exportTask(id) {
      return { ...task(id), attachments: attachments(id) };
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
        task: { ...selected, attachments: attachments(selected.id) },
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
        if (stopped) touchTask(taskId);
        return stopped?.id;
      });
    },

    mcpProjects: () => all('SELECT id, name, codeDirectory FROM projects WHERE codeDirectory IS NOT NULL ORDER BY name'),

    mcpTasks(projectId) {
      mcpProject(projectId);
      return all(`
        SELECT t.id, t.title, t.createdAt, t.updatedAt, t.tags, c.name AS column, j.state AS agentState,
          (c.name = 'К выполнению' AND c.isPlanning = 0 AND coalesce(j.state, '') NOT IN ('queued', 'running')) AS available
        FROM tasks t JOIN columns c ON c.id = t.columnId LEFT JOIN agent_runs j ON j.taskId = t.id
        WHERE c.projectId = ? AND t.archivedAt IS NULL ORDER BY c.position, t.position
      `, projectId).map(({ available, ...task }) => ({ ...withTaskTags(task), available: Boolean(available) }));
    },

    mcpContext,

    mcpAttachment(projectId, taskId, id, kind) {
      mcpProject(projectId);
      mcpTask(projectId, taskId);
      const file = kind === 'task'
        ? get('SELECT * FROM attachments WHERE taskId = ? AND id = ?', taskId, id)
        : get('SELECT a.* FROM note_attachments a JOIN notes n ON n.id = a.noteId WHERE n.projectId = ? AND a.id = ?', projectId, id);
      if (!file) throw new RequestError(404, 'Вложение не найдено.');
      return file;
    },

    claimMcpTask(projectId, taskId) {
      return transaction(() => {
        const selected = mcpProject(projectId);
        if (taskId) mcpTask(projectId, taskId);
        const candidate = get(`
          SELECT t.* FROM tasks t JOIN columns c ON c.id = t.columnId LEFT JOIN agent_runs j ON j.taskId = t.id
          WHERE c.projectId = ? AND c.name = 'К выполнению' AND c.isPlanning = 0 AND t.archivedAt IS NULL
            AND coalesce(j.state, '') NOT IN ('queued', 'running') AND (? IS NULL OR t.id = ?)
          ORDER BY c.position, t.position LIMIT 1
        `, projectId, taskId ?? null, taskId ?? null);
        if (!candidate && taskId) throw new RequestError(409, 'Карточка недоступна для ручного запуска.');
        if (!candidate) return null;
        const working = namedColumn(projectId, 'В работе');
        if (!working) throw new RequestError(409, 'На доске нужна колонка «В работе».');
        const claimId = randomUUID();
        run(`
          INSERT INTO agent_runs (id, taskId, provider, codeDirectory, state, createdAt)
          VALUES (?, ?, 'mcp', ?, 'running', ?)
          ON CONFLICT(taskId) DO UPDATE SET id = excluded.id, provider = excluded.provider,
            codeDirectory = excluded.codeDirectory, state = excluded.state, createdAt = excluded.createdAt,
            message = '', workspace = NULL
        `, claimId, candidate.id, selected.codeDirectory, Date.now());
        move(candidate, working.id, null);
        touchTask(candidate.id);
        return { claimId, ...mcpContext(projectId, candidate.id) };
      });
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
        touchTask(taskId);
        return taskDetails(taskId);
      });
    },
  };
}
