import { useEffect, useState, type DragEvent, type FormEvent } from 'react';
import { Check, Circle, MoreHorizontal, Paperclip, Plus, SlidersHorizontal } from 'lucide-react';
import { errorMessage, get, save, type Board, type Column, type Task } from './api';
import { ProjectEditor } from './project-editor';
import { ErrorMessage, Modal, ProjectGlyph } from './shared';
import { TaskEditor } from './task';

export function BoardScreen({ id }: { id: string }) {
  const [board, setBoard] = useState<Board>();
  const [error, setError] = useState('');
  const [task, setTask] = useState<Task>();
  const [projectEditor, setProjectEditor] = useState(false);
  const [columnEditor, setColumnEditor] = useState<Column | 'new'>();
  const [dragging, setDragging] = useState<string>();
  const [target, setTarget] = useState<{ columnId: string; beforeId: string | null }>();
  const [moving, setMoving] = useState(false);

  useEffect(() => {
    let current = true;
    get<Board>(`/projects/${id}`)
      .then((value) => { if (current) setBoard(value); })
      .catch((reason) => { if (current) setError(errorMessage(reason)); });
    return () => { current = false; };
  }, [id]);

  async function refresh() {
    try {
      setBoard(await get<Board>(`/projects/${id}`));
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  async function openTask(taskId: string) {
    setError('');
    try {
      setTask(await get<Task>(`/tasks/${taskId}`));
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  async function createTask(column: Column, title: string) {
    const created = await save<Task>(`/columns/${column.id}/tasks`, 'POST', { title });
    setTask(created);
    await refresh();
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
          <button className="button secondary settings-button" onClick={() => setProjectEditor(true)} aria-label="Настройки проекта"><SlidersHorizontal size={17} /></button>
          <button className="button primary" onClick={() => setColumnEditor('new')}><Plus size={17} /> Колонка</button>
        </div>
      </div>
      <ErrorMessage text={error} />
      <div className="board-scroll">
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
                <span className={`status-icon status-${column.done ? 'done' : index % 3}`}>
                  {column.done ? <Check size={12} /> : <Circle size={10} />}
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
                    <span>{item.title}</span>
                    {item.attachmentCount > 0 && <span className="task-files" aria-label={`Вложения: ${item.attachmentCount}`}><Paperclip size={14} />{item.attachmentCount}</span>}
                  </button>
                ))}
              </div>
              <div className={`column-end${target?.columnId === column.id && target.beforeId === null ? ' drop-end' : ''}`}>
                <QuickTask onCreate={(title) => createTask(column, title)} />
              </div>
            </section>
          ))}
        </div>
      </div>
      {projectEditor && <ProjectEditor project={board.project} onClose={() => setProjectEditor(false)} onSaved={() => { setProjectEditor(false); void refresh(); }} />}
      {columnEditor && <ColumnEditor projectId={id} column={columnEditor === 'new' ? undefined : columnEditor} onClose={() => setColumnEditor(undefined)} onSaved={() => { setColumnEditor(undefined); void refresh(); }} />}
      {task && <TaskEditor key={task.id} initialTask={task} columns={board.columns} onChange={() => { void refresh(); }} onClose={() => setTask(undefined)} />}
    </main>
  );
}

function QuickTask({ onCreate }: { onCreate: (title: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !title.trim()) return;
    setError('');
    setBusy(true);
    try {
      await onCreate(title);
      setTitle('');
      setOpen(false);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  if (!open) return <button className="add-task" onClick={() => setOpen(true)}><Plus size={17} /> Добавить задачу</button>;

  return (
    <form className="quick-task" onSubmit={submit}>
      <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={180} autoFocus required aria-label="Название новой задачи" placeholder="Название задачи" />
      <ErrorMessage text={error} />
      <div className="quick-actions">
        <button className="button primary" disabled={busy || !title.trim()}>Добавить</button>
        <button className="button quiet" type="button" onClick={() => setOpen(false)} disabled={busy}>Отмена</button>
      </div>
    </form>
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
