import { lazy, Suspense, useEffect, useState, type DragEvent, type FormEvent, type MouseEvent } from 'react';
import { Archive, ArchiveRestore, ArrowUpRight, CalendarDays, CalendarPlus, Check, Circle, History, MoreHorizontal, Paperclip, Plus, SlidersHorizontal } from 'lucide-react';
import { agentStates, errorMessage, get, openProjectDesign, save, setTaskArchived, type ArchivedTask, type Board, type Column, type Task } from './api';
import { ProjectEditor } from './project-editor';
import { ErrorMessage, Modal, ProjectGlyph } from './shared';
import { TaskEditor, TaskTimestamp } from './task';

const NotesScreen = lazy(() => import('./notes'));
type ProjectTab = 'tasks' | 'notes';

function projectTab(): ProjectTab {
  return new URLSearchParams(window.location.search).get('tab') === 'notes' ? 'notes' : 'tasks';
}

export function BoardScreen({ id, onProjectDeleted }: { id: string; onProjectDeleted: () => void }) {
  const [board, setBoard] = useState<Board>();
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
  const watchAgent = tab === 'tasks' && Boolean(board?.project.codeDirectory || board?.columns.some((column) =>
    column.tasks.some((task) => task.agentState === 'queued' || task.agentState === 'running')));

  useEffect(() => {
    let current = true;
    get<Board>(`/projects/${id}`)
      .then((value) => { if (current) setBoard(value); })
      .catch((reason) => { if (current) setError(errorMessage(reason)); });
    return () => { current = false; };
  }, [id]);

  useEffect(() => {
    if (!watchAgent) return;
    let current = true;
    const timer = window.setInterval(() => {
      void get<Board>(`/projects/${id}`).then((value) => {
        if (current) setBoard(value);
      }).catch(() => {});
    }, 2200);
    return () => { current = false; window.clearInterval(timer); };
  }, [id, watchAgent]);

  useEffect(() => {
    const syncTab = () => setTab(projectTab());
    window.addEventListener('popstate', syncTab);
    return () => window.removeEventListener('popstate', syncTab);
  }, []);

  function switchTab(event: MouseEvent<HTMLAnchorElement>, next: ProjectTab) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (next === tab) return;
    window.history.pushState(null, '', event.currentTarget.href);
    setTab(next);
  }

  async function refresh() {
    try {
      setBoard(await get<Board>(`/projects/${id}`));
    } catch (reason) {
      setError(errorMessage(reason));
    }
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

  async function openTask(taskId: string) {
    setError('');
    try {
      const task = await get<Task>(`/tasks/${taskId}`);
      setTaskEditor({ columnId: task.columnId, task });
    } catch (reason) {
      setError(errorMessage(reason));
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
      await save(`/tasks/${taskId}/position`, 'PATCH', { columnId, beforeId });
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

  if (!board) return (
    <main className="workspace">
      {error ? <ErrorMessage text={error} /> : <p className="loading" role="status">Загрузка доски…</p>}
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
        {board.project.designFile && (
          <button className="open-design" title={`OpenPencil · ${board.project.designFile}`}
            disabled={openingDesign} onClick={() => { void openDesign(); }}>
            {openingDesign ? 'Открываю…' : 'Открыть макет'} <ArrowUpRight size={16} aria-hidden="true" />
          </button>
        )}
      </nav>
      <ErrorMessage text={error} />
      {tab === 'tasks' ? <div className="board-scroll">
        <div className="board" aria-label="Доска задач">
          {board.columns.map((column, index) => (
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
                <span className="column-count">{column.tasks.length}</span>
                <button className="icon-button column-menu" aria-label={`Переименовать колонку «${column.name}»`} onClick={() => setColumnEditor(column)}><MoreHorizontal size={19} /></button>
              </header>
              <div className="column-tasks">
                {column.tasks.map((item) => (
                  <button
                    key={item.id}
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
                    <span className="task-card-content">
                      <span>{item.title}</span>
                      {item.agentState && <span className={`task-agent-state state-${item.agentState}`}>{agentStates[item.agentState]}</span>}
                      {item.attachmentCount > 0 && <span className="task-files" aria-label={`Вложения: ${item.attachmentCount}`}><Paperclip size={14} />{item.attachmentCount}</span>}
                    </span>
                    {item.photoId && <img
                      key={item.photoId}
                      className="task-thumbnail"
                      src={`/api/attachments/${item.photoId}/thumbnail`}
                      alt=""
                      width={72}
                      height={54}
                      loading="lazy"
                      decoding="async"
                      draggable={false}
                      onError={(event) => { event.currentTarget.hidden = true; }}
                    />}
                    {!!item.tags?.length && (
                      <span className="task-tags task-card-tags">
                        {item.tags.map((tag) => <span className="task-tag" key={tag} title={tag}><span>{tag}</span></span>)}
                      </span>
                    )}
                    {(item.createdAt != null || item.updatedAt != null) && (
                      <span className="task-card-dates">
                        {item.createdAt != null && (
                          <span><CalendarPlus size={12} aria-hidden="true" /><TaskTimestamp value={item.createdAt} compactLabel="Создана" /></span>
                        )}
                        {item.updatedAt != null && (
                          <span><History size={12} aria-hidden="true" /><TaskTimestamp value={item.updatedAt} compactLabel="Обновлена" /></span>
                        )}
                      </span>
                    )}
                  </button>
                ))}
              </div>
              <div className={`column-end${target?.columnId === column.id && target.beforeId === null ? ' drop-end' : ''}`}>
                <button className="add-task" onClick={() => setTaskEditor({ columnId: column.id })}>
                  <Plus size={17} /> Добавить задачу
                </button>
              </div>
            </section>
          ))}
        </div>
      </div> : (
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
      {taskEditor && (
        <TaskEditor
          key={taskEditor.task?.id ?? taskEditor.columnId}
          initialTask={taskEditor.task}
          initialColumnId={taskEditor.columnId}
          columns={board.columns}
          onChange={() => { void refresh(); }}
          onClose={() => setTaskEditor(undefined)}
        />
      )}
    </main>
  );
}

const archiveDate = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium' });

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
                  <p>{task.columnName} · {archiveDate.format(task.archivedAt)}</p>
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
