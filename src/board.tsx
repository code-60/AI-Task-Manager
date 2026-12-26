import { lazy, Suspense, useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent, type MouseEvent } from 'react';
import { Archive, ArchiveRestore, ArrowUpRight, CalendarDays, Check, Circle, MoreHorizontal, Plus, SlidersHorizontal } from 'lucide-react';
import { errorMessage, get, openProjectDesign, save, setTaskArchived, type ArchivedTask, type Board, type Column, type Task } from './api';
import { ProjectEditor } from './project-editor';
import { ErrorMessage, Modal, ProjectGlyph } from './shared';
import { TaskEditor } from './task';
import { BoardTools, CardContent, CopyLink, emptyFilters, filterQuery, Sessions } from './board-work';

const Planning = lazy(() => import('./planning'));
const NotesScreen = lazy(() => import('./notes'));
const donePage = 40;
type ProjectTab = 'tasks' | 'notes' | 'sessions' | 'owner' | 'ideas' | 'resources';

function projectTab(): ProjectTab {
  const tab = new URLSearchParams(window.location.search).get('tab');
  return tab === 'notes' || tab === 'ideas' || tab === 'resources' || tab === 'sessions' || tab === 'owner' ? tab : 'tasks';
}

function taskAddress(number?: string) {
  const url = new URL(window.location.href);
  if (number) url.searchParams.set('task', number);
  else url.searchParams.delete('task');
  window.history.replaceState(null, '', url);
}

export function BoardScreen({ id, onProjectDeleted }: { id: string; onProjectDeleted: () => void }) {
  const [loaded, setLoaded] = useState<{ board: Board; full: boolean }>();
  const board = loaded?.board;
  const [error, setError] = useState('');
  const [taskEditor, setTaskEditor] = useState<{ columnId: string; task?: Task }>();
  const [projectEditor, setProjectEditor] = useState(false);
  const [openingDesign, setOpeningDesign] = useState(false);
  const [columnEditor, setColumnEditor] = useState<Column | 'new'>();
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [dragging, setDragging] = useState<string>();
  const [target, setTarget] = useState<{ columnId: string; beforeId: string | null }>();
  const [moving, setMoving] = useState(false);
  const [tab, setTab] = useState(projectTab);
  const [filters, setFilters] = useState(emptyFilters);
  const [doneLimit, setDoneLimit] = useState(donePage);
  const [loadingError, setLoadingError] = useState('');
  const latestLoad = useRef(0);
  const full = tab === 'sessions' || tab === 'owner';
  const query = full ? '' : `?doneLimit=${doneLimit}&${filterQuery(filters)}`;

  const refresh = useCallback(async () => {
    const sequence = ++latestLoad.current;
    try {
      const value = await get<Board>(`/projects/${id}${query}`);
      if (sequence === latestLoad.current) { setLoaded({ board: value, full }); setLoadingError(''); }
    } catch (reason) {
      if (sequence === latestLoad.current) setLoadingError(errorMessage(reason));
    }
  }, [id, query, full]);

  useEffect(() => {
    void refresh();
    return () => { latestLoad.current++; };
  }, [refresh]);

  useEffect(() => {
    if (dragging || moving) return;
    let active = true;
    let checking = false;
    async function check() {
      if (document.hidden || checking) return;
      checking = true;
      try {
        const { revision } = await get<{ revision: string }>(`/projects/${id}/revision`);
        if (active && (revision !== board?.revision || loadingError)) await refresh();
      } catch (reason) {
        if (active) setLoadingError(errorMessage(reason));
      } finally {
        checking = false;
      }
    }
    const timer = window.setInterval(check, 3000);
    document.addEventListener('visibilitychange', check);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [id, board?.revision, refresh, dragging, moving, loadingError]);

  const openTask = useCallback(async (taskId: string) => {
    setError('');
    try {
      const task = await get<Task>(`/tasks/${encodeURIComponent(taskId)}`);
      if (task.projectId !== id) throw new Error('Задача относится к другому проекту.');
      setTaskEditor({ columnId: task.columnId, task });
      taskAddress(task.number);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }, [id]);

  useEffect(() => {
    const locate = () => {
      setTab(projectTab());
      const number = new URLSearchParams(window.location.search).get('task');
      if (number) void openTask(number);
    };
    locate();
    window.addEventListener('popstate', locate);
    return () => window.removeEventListener('popstate', locate);
  }, [openTask]);

  function closeTask() {
    taskAddress();
    setTaskEditor(undefined);
  }

  function switchTab(event: MouseEvent<HTMLAnchorElement>, next: ProjectTab) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (next === tab) return;
    window.history.pushState(null, '', event.currentTarget.href);
    setTab(next);
  }

  async function openDesign() {
    setOpeningDesign(true);
    setError('');
    try {
      await openProjectDesign(id);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setOpeningDesign(false);
    }
  }

  function dropTarget(event: DragEvent, columnId: string, beforeId: string | null) {
    if (!dragging || moving) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setTarget((previous) => previous?.columnId === columnId && previous.beforeId === beforeId
      ? previous : { columnId, beforeId });
  }

  async function drop(event: DragEvent, columnId: string, beforeId: string | null) {
    if (!dragging || moving) return;
    event.preventDefault();
    event.stopPropagation();
    const taskId = dragging;
    clearDrag();
    if (beforeId === taskId) return;
    setMoving(true);
    setError('');
    try {
      const task = board?.columns.flatMap((column) => column.tasks).find((item) => item.id === taskId);
      await save(`/tasks/${taskId}/position`, 'PATCH', { columnId, beforeId, version: task?.version });
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      await refresh();
      setMoving(false);
    }
  }

  function clearDrag() {
    setDragging(undefined);
    setTarget(undefined);
  }

  if (!loaded || !board) return (
    <main className="workspace">
      {loadingError ? <ErrorMessage text={loadingError} /> : <p className="loading" role="status">Загрузка доски…</p>}
    </main>
  );

  return (
    <main className="workspace board-page">
      <div className="page-heading board-heading">
        <div className="heading-project">
          <ProjectGlyph color={board.project.color} large />
          <div>
            <h1>{board.project.name}</h1>
            {board.project.description && <p>{board.project.description}</p>}
          </div>
        </div>
        <div className="board-actions">
          {tab === 'tasks' && <button className="button secondary" onClick={() => setArchiveOpen(true)}><Archive size={17} /> Архив</button>}
          <button className="button secondary settings-button" onClick={() => setProjectEditor(true)} aria-label="Настройки проекта"><SlidersHorizontal size={17} /></button>
          {tab === 'tasks' && <button className="button primary" onClick={() => setColumnEditor('new')}><Plus size={17} /> Колонка</button>}
        </div>
      </div>
      <nav className="project-tabs" aria-label="Разделы проекта">
        <a href={`/projects/${id}`} aria-current={tab === 'tasks' ? 'page' : undefined} onClick={(event) => switchTab(event, 'tasks')}>Tasks</a>
        <a href={`/projects/${id}?tab=notes`} aria-current={tab === 'notes' ? 'page' : undefined} onClick={(event) => switchTab(event, 'notes')}>Notes</a>
        <a href={`/projects/${id}?tab=sessions`} aria-current={tab === 'sessions' ? 'page' : undefined} onClick={(event) => switchTab(event, 'sessions')}>Кто чем занят</a>
        <a href={`/projects/${id}?tab=owner`} aria-current={tab === 'owner' ? 'page' : undefined} onClick={(event) => switchTab(event, 'owner')}>Ждёт владельца</a>
        <a href={`/projects/${id}?tab=ideas`} aria-current={tab === 'ideas' ? 'page' : undefined} onClick={(event) => switchTab(event, 'ideas')}>Идеи</a>
        <a href={`/projects/${id}?tab=resources`} aria-current={tab === 'resources' ? 'page' : undefined} onClick={(event) => switchTab(event, 'resources')}>Ресурсы</a>
        {board.project.designFile && (
          <button className="open-design" title={`FigEditAI · ${board.project.designFile}`}
            disabled={openingDesign} onClick={() => { void openDesign(); }}>
            {openingDesign ? 'Открываю…' : 'Открыть макет'} <ArrowUpRight size={16} aria-hidden="true" />
          </button>
        )}
      </nav>
      {board.project.pausedUntil && new Date(board.project.pausedUntil+'T00:00:00').getTime() > Date.now() &&
        <p className="board-pause">Работа на паузе до {board.project.pausedUntil.split('-').reverse().join('.')}</p>}
      <ErrorMessage text={error} />
      <ErrorMessage text={loadingError} />
      {tab === 'tasks' && (
        <BoardTools board={board} filters={filters} openTask={openTask}
          onChange={(value) => { setFilters(value); setDoneLimit(donePage); }} />
      )}
      {full !== loaded.full && !loadingError && <p className="loading" role="status">Загрузка…</p>}
      {tab === 'tasks' && !loaded.full && <div className="board-scroll">
        <div className="board" aria-label="Доска задач">
          {board.columns.map((column, index) => (!filters.columnId || filters.columnId === column.id) && (
            <section
              className={`column${target?.columnId === column.id ? ' column-active' : ''}`}
              key={column.id}
              aria-label={column.name}
              onDragOver={(event) => dropTarget(event, column.id, null)}
              onDrop={(event) => { void drop(event, column.id, null); }}
            >
              <header className="column-header">
                <span className={`status-icon status-${column.done ? 'done' : Math.max(0, index - 1) % 3}`}>
                  {column.isPlanning ? <CalendarDays size={12} /> : column.done ? <Check size={12} /> : <Circle size={10} />}
                </span>
                <h2>{column.name}</h2>
                <span className="column-count">{column.total}</span>
                <button className="icon-button column-menu" aria-label={`Переименовать колонку «${column.name}»`} onClick={() => setColumnEditor(column)}><MoreHorizontal size={19} /></button>
              </header>
              <div className="column-tasks">
                {column.tasks.map((item) => (
                  <div className="board-card" key={item.id}>
                    <button
                      className={`task-card${dragging === item.id ? ' is-dragging' : ''}${target?.beforeId === item.id && dragging !== item.id ? ' drop-before' : ''}`}
                      draggable={!moving}
                      onDragStart={(event) => {
                        event.dataTransfer.effectAllowed = 'move';
                        event.dataTransfer.setData('text/plain', item.id);
                        setDragging(item.id);
                      }}
                      onDragEnd={clearDrag}
                      onDragOver={(event) => dropTarget(event, column.id, item.id)}
                      onDrop={(event) => { void drop(event, column.id, item.id); }}
                      onClick={() => { void openTask(item.id); }}
                    >
                      <CardContent item={item} />
                    </button>
                    <CopyLink number={item.number} projectId={id} />
                  </div>
                ))}
                {column.total > column.tasks.length && (
                  <button className="button secondary load-tasks" onClick={() => setDoneLimit(column.tasks.length + donePage)}>
                    Показать ещё {Math.min(donePage, column.total - column.tasks.length)} · {column.tasks.length} из {column.total}
                  </button>
                )}
              </div>
              <div className={`column-end${target?.columnId === column.id && target.beforeId === null ? ' drop-end' : ''}`}>
                <button className="add-task" onClick={() => setTaskEditor({ columnId: column.id })}>
                  <Plus size={17} /> Добавить задачу
                </button>
              </div>
            </section>
          ))}
        </div>
      </div>}
      {full && loaded.full && (
        <Sessions board={board} openTask={openTask} owner={tab === 'owner'} />
      )}
      {(tab === 'ideas' || tab === 'resources') && (
        <Suspense fallback={<p className="loading">Загрузка…</p>}>
          <Planning projectId={id} tab={tab} onOpenTask={openTask} onChange={refresh} />
        </Suspense>
      )}
      {tab === 'notes' && (
        <Suspense fallback={<p className="loading" role="status">Загрузка заметок…</p>}>
          <NotesScreen projectId={id} />
        </Suspense>
      )}
      {projectEditor && (
        <ProjectEditor
          project={board.project}
          onClose={() => setProjectEditor(false)}
          onSaved={() => { setProjectEditor(false); setError(''); void refresh(); }}
          onDeleted={onProjectDeleted}
        />
      )}
      {columnEditor && <ColumnEditor projectId={id} column={columnEditor === 'new' ? undefined : columnEditor} onClose={() => setColumnEditor(undefined)} onSaved={() => { setColumnEditor(undefined); void refresh(); }} />}
      {archiveOpen && <ArchiveDialog projectId={id} onClose={() => setArchiveOpen(false)} onRestore={() => { void refresh(); }} />}
      {taskEditor?.task?.archivedAt != null ? (
        <ArchivedPreview task={taskEditor.task} onClose={closeTask} onRestore={(taskId) => { void refresh(); void openTask(taskId); }} />
      ) : taskEditor && (
        <TaskEditor
          project={board.project}
          key={taskEditor.task?.id ?? taskEditor.columnId}
          initialTask={taskEditor.task}
          initialColumnId={taskEditor.columnId}
          columns={board.columns}
          onChange={() => { void refresh(); }}
          onClose={closeTask}
        />
      )}
    </main>
  );
}

const archiveDate = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium' });

function ArchivedPreview({ task, onClose, onRestore }: { task: Task; onClose: () => void; onRestore: (id: string) => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function restore() {
    setBusy(true);
    try {
      await setTaskArchived(task.id, false);
      onRestore(task.id);
    } catch (reason) {
      setError(errorMessage(reason));
      setBusy(false);
    }
  }

  return (
    <Modal title={`${task.number} · В архиве`} onClose={onClose}>
      <div className="archive-content archived-preview">
        <h3>{task.title}</h3>
        <p>{task.description}</p>
        {task.attachments.map((file) => <a key={file.id} href={`/api/attachments/${file.id}`} download={file.filename}>{file.filename}</a>)}
        <ErrorMessage text={error} />
        <button className="button secondary" disabled={busy} onClick={() => { void restore(); }}>
          <ArchiveRestore size={16} /> Восстановить и открыть
        </button>
      </div>
    </Modal>
  );
}

function ArchiveDialog({ projectId, onClose, onRestore }: {
  projectId: string;
  onClose: () => void;
  onRestore: () => void;
}) {
  const [tasks, setTasks] = useState<ArchivedTask[]>();
  const [error, setError] = useState('');
  const [restoring, setRestoring] = useState<string>();

  useEffect(() => {
    let current = true;
    get<ArchivedTask[]>(`/projects/${projectId}/archive`)
      .then((items) => { if (current) setTasks(items); })
      .catch((reason) => { if (current) setError(errorMessage(reason)); });
    return () => { current = false; };
  }, [projectId]);

  async function restore(id: string) {
    if (restoring) return;
    setError('');
    setRestoring(id);
    try {
      await setTaskArchived(id, false);
      setTasks((items) => items?.filter((item) => item.id !== id));
      onRestore();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setRestoring(undefined);
    }
  }

  return (
    <Modal title="Архив задач" onClose={() => { if (!restoring) onClose(); }}>
      <div className="archive-content">
        <ErrorMessage text={error} />
        {!tasks && !error && <p className="loading" role="status">Загрузка архива…</p>}
        {tasks?.length === 0 && <p className="loading" role="status">Архив пуст.</p>}
        {!!tasks?.length && (
          <ul className="archive-list">
            {tasks.map((task) => (
              <li key={task.id} className="archive-row">
                <div>
                  <h3>{task.title}</h3>
                  <p>{task.number} · {task.columnName} · {archiveDate.format(task.archivedAt)}</p>
                </div>
                <button className="button secondary" disabled={Boolean(restoring)} onClick={() => { void restore(task.id); }}>
                  <ArchiveRestore size={16} /> {restoring === task.id ? 'Возвращаю…' : 'Восстановить'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}

function ColumnEditor({ projectId, column, onClose, onSaved }: {
  projectId: string;
  column?: Column;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(column?.name ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      await save(column ? `/columns/${column.id}` : `/projects/${projectId}/columns`, column ? 'PATCH' : 'POST', { name });
      onSaved();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={column ? 'Название колонки' : 'Новая колонка'} onClose={() => { if (!busy) onClose(); }}>
      <form className="editor-form" onSubmit={submit}>
        <label>Название<input value={name} maxLength={60} onChange={(event) => setName(event.target.value)} autoFocus required /></label>
        <ErrorMessage text={error} />
        <div className="form-actions">
          <button type="button" className="button secondary" onClick={onClose} disabled={busy}>Отмена</button>
          <button className="button primary" disabled={busy || !name.trim()}>{column ? 'Сохранить' : 'Добавить колонку'}</button>
        </div>
      </form>
    </Modal>
  );
}
