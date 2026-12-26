import { mergeChecks } from '../shared/merge';
import { Reviews } from './reviews';
import { emptyReview, type ReviewData } from '../shared/reviews';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Archive, ChevronDown, Copy, Download, FileAudio, FileImage, FileVideo, Paperclip, Pencil, Plus, Trash2, Upload, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { maxTaskTagLength, maxTaskTags, normalizeTaskTags } from '../shared/task-tags';
import { agentNames, agentStates, errorMessage, exportMarkdown, get, removeAttachment, save, saveTask, setTaskArchived, stopTaskAgent, type Attachment, type Column, type Task } from './api';
import { Activity, WorkFields, workOf } from './task-work';
import { VersionConflict, type Board, type Work } from './api';
import { ErrorMessage, Modal } from './shared';

type PendingFile = { id: string; file: File; private?:boolean };
const taskDate = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'medium' });
const compactTaskDate = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

export function TaskTimestamp({ value, compactLabel }: { value: number | null; compactLabel?: string }) {
  if (value == null) return <span>Нет данных</span>;
  const dateTime = new Date(value).toISOString();
  const full = taskDate.format(value);
  if (!compactLabel) return <time dateTime={dateTime}>{full}</time>;

  const description = `${compactLabel} ${full}`;
  return (
    <time dateTime={dateTime} title={description}>
      <span className="task-date-description">{description}</span>
      <span aria-hidden="true">{compactTaskDate.format(value)}</span>
    </time>
  );
}

export function TaskEditor({ initialTask, initialColumnId, columns, project, onChange, onClose }: {
  initialTask?: Task;
  initialColumnId: string;
  columns: Column[];
  project: Board['project'];
  onChange: () => void;
  onClose: () => void;
}) {
  const [task, setTask] = useState(initialTask);
  const [section, setSection] = useState<'task'|'work'|'log'|'review'>('task');
  const [review,setReview] = useState<ReviewData>(initialTask?.review ?? emptyReview);
  const [captionDrafts,setCaptionDrafts] = useState<Record<string,string>>({});
  const [reviewDraft,setReviewDraft] = useState(false);
  const reviewChanged = JSON.stringify(review) !== JSON.stringify(task?.review ?? emptyReview);
  const [entry,setEntry] = useState('');
  const [author,setAuthor] = useState('');
  const [work,setWork] = useState<Work>(() => workOf(initialTask));
  const [conflict,setConflict] = useState<Task>();
  const [title, setTitle] = useState(initialTask?.title ?? '');
  const [description, setDescription] = useState(initialTask?.description ?? '');
  const [columnId, setColumnId] = useState(initialColumnId);
  const [tags, setTags] = useState(initialTask?.tags ?? []);
  const [tagInput, setTagInput] = useState('');
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [view, setView] = useState<'edit' | 'preview'>('edit');
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [exportOpen, setExportOpen] = useState(false);
  const [clipboardFallback, setClipboardFallback] = useState('');
  const [dropActive, setDropActive] = useState(false);
  const formId = useId();
  const descriptionId = useId();
  const tagInputId = useId();
  const tagListId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const suggestedTags = normalizeTaskTags(columns.flatMap((column) => column.tasks.flatMap((item) => item.tags ?? [])));
  const nextTags = normalizeTaskTags([...tags, tagInput]);
  const tagsChanged = JSON.stringify(nextTags) !== JSON.stringify(task?.tags ?? []);
  const dirty = title !== (task?.title ?? '') || description !== (task?.description ?? '')
    || columnId !== (task?.columnId ?? initialColumnId) || pendingFiles.length > 0 || tagsChanged || reviewChanged
    || JSON.stringify(work) !== JSON.stringify(workOf(task));
  const hasDraft = dirty || !!entry.trim() || reviewDraft || Object.keys(captionDrafts).length > 0;
  const canExport = Boolean(task) && !hasDraft;
  const taskId = task?.id;
  const agentState = task?.agentRun?.state;


  function adopt(fresh: Task, keepDraft = false) {
    const checks = keepDraft && task && reviewChanged
      ? mergeChecks(task.review.checks,review.checks,fresh.review.checks) : undefined;
    if (keepDraft && conflict && task) {
      const overlaps = (base:unknown,draft:unknown,newValue:unknown) => {
        const [a,b,c] = [base,draft,newValue].map((x) => JSON.stringify(x));
        return a !== b && a !== c && b !== c;
      };
      const collision = checks?.conflict || overlaps(task.title,title,fresh.title)
        || overlaps(task.description,description,fresh.description)
        || overlaps(task.tags,nextTags,fresh.tags) || overlaps(task.columnId,columnId,fresh.columnId)
        || (Object.keys(work) as (keyof Work)[]).some((key) => overlaps(task[key],work[key],fresh[key]))
        || (Object.keys(review) as (keyof ReviewData)[]).some((key) =>
          key !== 'checks' && overlaps(task.review[key],review[key],fresh.review[key]));
      if (collision && !window.confirm('Одни и те же поля изменились с обеих сторон. Перенести ваши значения для спорных полей в черновик?')) return;
    }
    if (!keepDraft || title === task?.title) setTitle(fresh.title);
    if (!keepDraft || description === task?.description) setDescription(fresh.description);
    if (!keepDraft || columnId === task?.columnId) setColumnId(fresh.columnId);
    if (!keepDraft || !tagsChanged) {
      setTags(fresh.tags);
      setTagInput('');
    }
    const updated = workOf(fresh);
    if (keepDraft) {
      const prior = workOf(task);
      for (const key of Object.keys(work) as (keyof Work)[]) {
        if (JSON.stringify(work[key]) !== JSON.stringify(prior[key])) Object.assign(updated, {[key]:work[key]});
      }
    }
    setWork(updated);
    if (!keepDraft || !reviewChanged) setReview(fresh.review);
    else {
      const merged = {...fresh.review};
      for (const key of Object.keys(review) as (keyof ReviewData)[]) {
        if (JSON.stringify(review[key]) !== JSON.stringify(task?.review[key])) Object.assign(merged, {[key]:review[key]});
      }
      if (checks) merged.checks = checks.merged;
      setReview(merged);
    }
    setTask(fresh);
    setConflict(undefined);
    setError('');
  }

  function applyActivity(fresh: Task) {
    if (!hasDraft || fresh.version === (task?.version ?? 0) + 1) adopt(fresh, dirty);
    else {
      setTask((old) => old && {...old, entries:fresh.entries,history:fresh.history});
      setConflict(fresh);
    }
    onChange();
  }

  useEffect(() => {
    if (!taskId || busy || conflict) return;
    let current = true;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void get<Task>(`/tasks/${taskId}`).then((fresh) => {
        if (!current || fresh.version === task?.version) return;
        if (hasDraft) setConflict(fresh);
        else adopt(fresh);
      }).catch(() => {});
    }, 4500);
    return () => { current = false; window.clearInterval(timer); };
  }, [taskId,task?.version,hasDraft,busy,conflict]);

  function close() {
    if (busy) return;
    if (!hasDraft || window.confirm('Закрыть задачу без сохранения изменений?')) onClose();
  }

  async function runAction(action: () => Promise<void>) {
    if (busy) return false;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      return true;
    } catch (reason) {
      if (reason instanceof VersionConflict) setConflict(reason.task);
      setError(errorMessage(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function queueFiles(files: File[]) {
    if (!files.length || busy) return;
    setError('');
    setNotice('');
    if (pendingFiles.length + files.length > 20) {
      setError('За одно сохранение можно добавить до 20 файлов.');
      return;
    }
    const largeFile = files.find((file) => file.size >= 500 * 1024 * 1024);
    if (largeFile) {
      setError(`Файл «${largeFile.name}» превышает допустимый размер.`);
      return;
    }
    setPendingFiles([...pendingFiles, ...files.map((file) => ({ id: crypto.randomUUID(), file }))]);
  }

  function applyTemplate(kind: 'release'|'bug') {
    const text = kind === 'bug' ? '## Шаги\n\n## Ожидалось\n\n## Получилось\n\n## Версия\n\n' :
      '## Изменения\n\n## Установка\n\n## Возврат к прошлой версии\n\n';
    setDescription((value) => value.trim() ? value + '\n\n' + text : text);
    setReview({...review,kind});
    setNotice(kind === 'release' ? 'Поля выпуска доступны в «Проверке и вопросах».' : 'Добавьте шаги и снимок ошибки.');
  }

  function addTag() {
    if (busy || nextTags.length > maxTaskTags) return;
    setTags(nextTags);
    setTagInput('');
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !title.trim() || (task && !dirty)) return;
    setSaving(true);
    try {
      await runAction(async () => {
        if (conflict) throw new VersionConflict(conflict);
        const saved = await saveTask(task?.id, {
          review:reviewChanged ? review : undefined,
          privateFiles:pendingFiles.flatMap((f,i) => f.private ? [i] : []),
          title, description, columnId, ...work, author, version:task?.version, tags: tagsChanged ? nextTags : undefined,
        }, pendingFiles.map(({ file }) => file));
        adopt(saved);
        if (!task) window.history.replaceState(null,'',`/projects/${project.id}?task=${encodeURIComponent(saved.number)}`);
        setPendingFiles([]);
        setNotice('Задача сохранена.');
        onChange();
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      wide
      title={task ? task.number : 'Новая задача'}
      onClose={close}
      actions={task && (
        <button
          type="button"
          className="button secondary"
          aria-expanded={canExport && exportOpen}
          title={!canExport ? 'Сохраните изменения перед экспортом' : undefined}
          disabled={busy || !canExport}
          onClick={() => setExportOpen(!exportOpen)}
        >
          <Download size={16} /> Экспорт <ChevronDown size={14} />
        </button>
      )}
    >
      {task && canExport && exportOpen && (
        <section className="export-panel" aria-label="Форматы экспорта">
          <button className="button secondary" disabled={busy} onClick={() => {
            void runAction(async () => {
              const markdown = await exportMarkdown(task.id);
              try {
                await navigator.clipboard.writeText(markdown);
                setClipboardFallback('');
                setNotice('Markdown скопирован.');
              } catch {
                setClipboardFallback(markdown);
              }
            });
          }}><Copy size={16} /> Скопировать Markdown</button>
          <a className="button secondary" href={`/api/tasks/${task.id}/export/zip`} download>
            <Download size={16} /> Скачать ZIP с вложениями
          </a>
          {clipboardFallback && <textarea className="clipboard-fallback" rows={5} value={clipboardFallback} readOnly aria-label="Markdown для копирования" onFocus={(event) => event.target.select()} />}
        </section>
      )}
      {task?.agentRun && (
        <section className="agent-result" aria-label="Запуск агента">
          <div className="agent-result-header">
            <div>
              <strong>{agentNames[task.agentRun.provider]}</strong>
              <span className={`task-agent-state state-${task.agentRun.state}`} role="status">{agentStates[task.agentRun.state]}</span>
            </div>
            {(agentState === 'queued' || agentState === 'running') && (
              <button type="button" className="button secondary" disabled={busy} onClick={() => {
                void runAction(async () => {
                  const fresh = await stopTaskAgent(task.id);
                  applyActivity(fresh);
                });
              }}>{task.agentRun.provider === 'mcp' ? 'Снять назначение' : 'Остановить запуск'}</button>
            )}
          </div>
          {task.agentRun.workspace && (
            <label>Рабочая копия<input readOnly value={task.agentRun.workspace} onFocus={(event) => event.currentTarget.select()} /></label>
          )}
          {task.agentRun.message && <pre>{task.agentRun.message}</pre>}
        </section>
      )}

      <nav className="task-sections" aria-label="Поля карточки">
        <button type="button" aria-pressed={section === 'task'} onClick={() => setSection('task')}>Задача</button>
        <button type="button" aria-pressed={section === 'work'} onClick={() => setSection('work')}>Работа</button>
        <button type="button" aria-pressed={section === 'review'} onClick={() => setSection('review')}>Проверка и вопросы{task?.ownerPending ? ' •' : ''}</button>
        {task && <button type="button" aria-pressed={section === 'log'} onClick={() => setSection('log')}>Лента и история · {task.entries.length}</button>}
        <label>Автор<input value={author} maxLength={100} placeholder="Имя или сессия" onChange={(e) => setAuthor(e.target.value)} /></label>
      </nav>
      {conflict && <div role="alert" className="work-conflict">
        <strong>Есть новая версия №{conflict.version}. Ваш черновик остаётся в этом окне.</strong>
        <details><summary>Посмотреть свежие данные</summary>
          <pre>{[conflict.title, conflict.description, conflict.tags.join(', '),columns.find(c => c.id === conflict.columnId)?.name,
            conflict.assignee,conflict.now,conflict.next,conflict.state,conflict.wait?.target, JSON.stringify(conflict.review,null,2)].join('\n')}</pre>
        </details>
        <button className="button secondary" type="button" onClick={() => adopt(conflict,true)}>Перенести мои правки в новую версию</button>
        <button className="button secondary" type="button" onClick={() => {
          if (window.confirm('Заменить текст черновика актуальной версией с доски?')) adopt(conflict);
        }}>Загрузить версию с доски</button>
      </div>}
      <div className="task-modal-content">
        <form id={formId} className="task-fields" onSubmit={(event) => { void submit(event); }}>

          <div hidden={section !== 'review'}>
            <Reviews task={task} project={project} busy={busy} value={review} onChange={setReview} onDraftChange={setReviewDraft}
              onAction={(body) => runAction(async () => {
                if (!task || dirty || conflict) throw new Error('Сначала сохраните изменения карточки.');
                const fresh = await save<Task>(`/tasks/${task.id}/review`,'POST',{author,...body,version:task.version});
                adopt(fresh);
                onChange();
                setNotice('Сохранено.');
              })} />
          </div>
          {section === 'work' && <WorkFields work={work} onChange={setWork} columns={columns} busy={busy} />}
          {section === 'log' && task && <Activity task={task} busy={busy} text={entry} setText={setEntry}
            add={() => void runAction(async () => {
              const fresh = await save<Task>(`/tasks/${task.id}/entries`,'POST',{author,text:entry});
              applyActivity(fresh);
              setEntry('');
            })}
            mark={(id,obsolete) => void runAction(async () => {
              applyActivity(await save<Task>(`/tasks/${task.id}/entries/${id}`,'PATCH',{author,obsolete}));
            })}
            restore={(old) => {
              if (description !== task.description && !window.confirm('Заменить черновик описания?')) return;
              setDescription(old);
              setSection('task');
              setView('edit');
              setNotice('Прежнее описание в черновике. Проверьте и сохраните.');
            }} />}
          {section === 'task' && <>
          {!task && <div className="task-templates"><span>Шаблоны</span>
            <button type="button" className="work-link" disabled={busy || review.kind === 'bug'} onClick={() => applyTemplate('bug')}>Ошибка</button>
            <button type="button" className="work-link" disabled={busy || review.kind === 'release'} onClick={() => applyTemplate('release')}>Выпуск</button>
          </div>}
          {task?.idea && <a className="work-link" href={`/projects/${project.id}?tab=ideas&idea=${task.idea.id}`}
            target="_blank" rel="noreferrer">Из идеи «{task.idea.title}»</a>}
          <label className="task-title-label">
            Название
            <input className="task-title-input" value={title} disabled={busy} maxLength={180} autoFocus required onChange={(event) => setTitle(event.target.value)} />
          </label>
          {task && <dl className="task-dates">
            <div><dt>Создана</dt><dd><TaskTimestamp value={task.createdAt} /></dd></div>
            <div><dt>Обновлена</dt><dd><TaskTimestamp value={task.updatedAt} /></dd></div>
          </dl>}
          <label className="move-field">
            Колонка
            <select value={columnId} disabled={busy} onChange={(event) => setColumnId(event.target.value)}>
              {columns.map((column) => <option key={column.id} value={column.id}>{column.name}</option>)}
            </select>
          </label>
          <div className="task-tag-field">
            <label htmlFor={tagInputId}>Теги</label>
            {tags.length > 0 && <div className="task-tags">
              {tags.map((tag) => (
                <span className="task-tag" key={tag} title={tag}>
                  <span>{tag}</span>
                  <button type="button" className="icon-button" disabled={busy} aria-label={`Убрать тег «${tag}»`}
                    onClick={() => setTags((current) => current.filter((value) => value !== tag))}><X size={13} /></button>
                </span>
              ))}
            </div>}
            <div className="task-tag-input">
              <input id={tagInputId} list={tagListId} placeholder="Добавить тег" maxLength={maxTaskTagLength}
                value={tagInput} disabled={busy || tags.length >= maxTaskTags}
                onChange={(event) => setTagInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && tagInput.trim() && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    addTag();
                  }
                }} />
              <datalist id={tagListId}>
                {suggestedTags.map((tag) => <option key={tag} value={tag} />)}
              </datalist>
              <button type="button" className="button secondary" aria-label="Добавить тег" title="Добавить тег"
                disabled={busy || tags.length >= maxTaskTags || nextTags.length === tags.length} onClick={addTag}><Plus size={16} /></button>
            </div>
          </div>
          <div className="description-header">
            <label htmlFor={descriptionId}>Описание</label>
            <div className="segmented" role="group" aria-label="Режим описания">
              <button type="button" aria-pressed={view === 'edit'} onClick={() => setView('edit')}>Текст</button>
              <button type="button" aria-pressed={view === 'preview'} onClick={() => setView('preview')}>Просмотр</button>
            </div>
          </div>
          {view === 'edit'
            ? <textarea id={descriptionId} rows={9} disabled={busy} maxLength={100000} value={description} placeholder="Что нужно сделать?" onChange={(event) => setDescription(event.target.value)} />
            : <div className="markdown" id={descriptionId}>{description.trim() ? <ReactMarkdown skipHtml components={{
              a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
              img: ({ alt }) => <span>{alt}</span>,
            }}>{description}</ReactMarkdown> : <p>Описание пока пустое.</p>}</div>}
          {work.state === 'free' && <p className="work-hint">Во вкладке «Работа» можно указать исполнителя и состояние.</p>}
          {!review.checks.length && <p className="work-hint">Добавьте критерии «Готово, когда» во вкладке проверки.</p>}
          </>}
        </form>

        <section className="attachments" aria-label="Материалы задачи">
          <h3>Материалы</h3>
          <p className="work-hint">Закрытые файлы не попадут в экспорт, MCP и задания агентов.</p>
          <input type="file" ref={fileInput} multiple hidden onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            queueFiles(files);
          }} />
          <div
            className={`file-drop${dropActive ? ' file-drop-active' : ''}`}
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes('Files')) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
              if (!busy) setDropActive(true);
            }}
            onDragLeave={(event) => {
              if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropActive(false);
            }}
            onDrop={(event) => {
              event.preventDefault();
              setDropActive(false);
              queueFiles(Array.from(event.dataTransfer.files));
            }}
          >
            <Upload size={20} aria-hidden="true" />
            <p>Перетащите сюда файлы любого формата</p>
            <button className="button secondary" type="button" disabled={busy} onClick={() => fileInput.current?.click()}>
              Выбрать файлы
            </button>
          </div>
          {pendingFiles.length > 0 && (
            <section className="attachment-section" aria-label="Новые файлы к сохранению">
              <h4>К сохранению <span>{pendingFiles.length}</span></h4>
              <ul className="queued-files">
                {pendingFiles.map(({ id, file, private:restricted }) => (
                  <li className="queued-file" key={id}>
                    <Paperclip size={15} aria-hidden="true" />
                    <span title={file.name}>{file.name}</span>
                    <label className="work-check" title="Данные фирмы, наружу не отдавать">
                      <input type="checkbox" disabled={busy} checked={!!restricted}
                        onChange={(e) => setPendingFiles(pendingFiles.map((f) => f.id === id ? {...f,private:e.target.checked} : f))} />
                      Закрытый
                    </label>
                    <button className="icon-button" aria-label={`Убрать из очереди ${file.name}`} disabled={busy} onClick={() => {
                      setPendingFiles(pendingFiles.filter((pending) => pending.id !== id));
                      setError('');
                    }}><X size={16} /></button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {task && (
            <section className="attachment-section" aria-label="Сохранённые файлы">
              {Object.entries(captionDrafts).filter(([id]) => !task.attachments.some((f) => f.id === id)).map(([id,text]) =>
                <div className="work-log" key={id}>Файл удалён другой сессией. Ваша подпись<p>{text}</p>
                  <button type="button" className="work-link" onClick={() => setCaptionDrafts((all) => {
                    const next = {...all};
                    delete next[id];
                    return next;
                  })}>Закрыть черновик подписи</button>
                </div>)}
              <h4>Сохранённые файлы <span>{task.attachments.length}</span></h4>
              {task.attachments.length ? (
                <div className="attachment-list">
                  {task.attachments.map((item) => (
                    <AttachmentCard key={item.id} file={item} disabled={busy} draft={captionDrafts[item.id]}
                      onDraft={(value) => setCaptionDrafts((all) => {
                        const next = {...all};
                        if (value === undefined) delete next[item.id];
                        else next[item.id] = value;
                        return next;
                      })} onEdit={(fields) => runAction(async () => {
                      const updated = await save<Task>(`/attachments/${item.id}`, 'PATCH', { ...fields,author,version:task.version });
                      applyActivity(updated);
                    })} onRemove={() => {
                      if (!window.confirm(`Удалить вложение «${item.filename}»?`)) return;
                      void runAction(async () => {
                        await removeAttachment(item.id,task.version,author);
                        const updated = await get<Task>(`/tasks/${task.id}`);
                        applyActivity(updated);
                        onChange();
                      });
                    }} />
                  ))}
                </div>
              ) : <p className="attachment-empty">Пока нет сохранённых файлов.</p>}
            </section>
          )}
        </section>
      </div>
      <footer className="task-footer">
        {task && (
          <button
            type="button"
            className="button quiet"
            disabled={busy || hasDraft || !!conflict}
            title={hasDraft ? 'Сохраните изменения перед архивированием' : undefined}
            onClick={() => {
              void runAction(async () => {
                await setTaskArchived(task.id, true,task.version,author);
                onChange();
                onClose();
              });
            }}
          >
            <Archive size={16} /> В архив
          </button>
        )}
        <div className="task-feedback">
          <ErrorMessage text={error} />
          {notice && <p className="success" role="status">{notice}</p>}
        </div>
        <div className="form-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={close}>Закрыть карточку</button>
          <button className="button primary" form={formId} disabled={busy || !dirty || !title.trim() || !!conflict}>
            {saving ? 'Сохраняю…' : 'Сохранить'}
          </button>
        </div>
      </footer>
    </Modal>
  );
}

function AttachmentCard({ file, disabled, onEdit, onRemove, draft, onDraft }: {
  draft?:string;
  onDraft:(value?:string)=>void;
  file: Attachment;
  disabled: boolean;
  onEdit: (fields: {caption?:string;private?:boolean}) => Promise<boolean>;
  onRemove: () => void;
}) {
  const editing = draft !== undefined;
  const caption = draft ?? file.caption;
  const [previewError, setPreviewError] = useState(false);
  const url = `/api/attachments/${file.id}`;
  const image = file.mime.startsWith('image/');
  const video = file.mime.startsWith('video/');
  const audio = file.mime.startsWith('audio/');
  const FileType = image ? FileImage : video ? FileVideo : audio ? FileAudio : Paperclip;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!disabled && await onEdit({caption})) onDraft();
  }

  return (
    <article className={`attachment-card${!image && !video ? ' audio-attachment' : ''}`}>
      <div className={`media-preview${!image && !video ? ' audio-preview' : ''}`}>
        {previewError ? <FileType size={28} aria-label="Предпросмотр недоступен" />
          : image ? <a href={url} target="_blank" rel="noreferrer"><img src={`${url}/thumbnail`} alt={file.caption || file.filename} loading="lazy" onError={() => setPreviewError(true)} /></a>
          : video ? <video src={url} controls preload="metadata" aria-label={file.filename} onError={() => setPreviewError(true)} />
          : !audio ? <a href={url} download={file.filename}><Paperclip size={16} /> Скачать файл</a>
          : <audio src={url} controls preload="metadata" aria-label={file.filename} onError={() => setPreviewError(true)} />}
      </div>
      <div className="attachment-description">
        <div className="attachment-title">
          <span title={file.filename}>{file.filename}</span>
          <a className="icon-button" href={`${url}?download=1`} aria-label={`Скачать ${file.filename}`}><Download size={15} /></a>
          <button className="icon-button" type="button" disabled={disabled} aria-label={`Подпись к файлу ${file.filename}`} onClick={() => { if (!editing) onDraft(file.caption); }}><Pencil size={14} /></button>
          <button className="icon-button danger" type="button" disabled={disabled || editing} aria-label={`Удалить ${file.filename}`} onClick={onRemove}><Trash2 size={15} /></button>
        </div>
        <label className="work-check private-check">
          <input type="checkbox" disabled={disabled} checked={file.private}
            onChange={(e) => {void onEdit({private:e.target.checked});}} />
          Данные фирмы, наружу не отдавать
        </label>
        {file.sha256 && <details className="file-digest"><summary>SHA-256</summary><code>{file.sha256}</code></details>}
        {previewError && <p>Оригинал доступен для скачивания.</p>}
        {editing ? (
          <form className="caption-form" onSubmit={(event) => { void submit(event); }}>
            <input value={caption} maxLength={500} autoFocus onChange={(event) => onDraft(event.target.value)} aria-label="Подпись к вложению" />
            <button className="button secondary" disabled={disabled}>Сохранить</button>
            <button type="button" className="icon-button" aria-label="Отменить подпись" onClick={() => onDraft()}><X size={14}/></button>
          </form>
        ) : file.caption && <p>{file.caption}</p>}
      </div>
    </article>
  );
}
