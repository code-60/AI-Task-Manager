import { useRef, useState, type FormEvent } from 'react';
import { ChevronDown, Copy, Download, FileAudio, FileImage, FileVideo, Paperclip, Pencil, Trash2, Upload } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { errorMessage, exportMarkdown, get, removeAttachment, save, upload, type Attachment, type Column, type Task } from './api';
import { ErrorMessage, Modal } from './shared';

export function TaskEditor({ initialTask, columns, onChange, onClose }: {
  initialTask: Task;
  columns: Column[];
  onChange: () => void;
  onClose: () => void;
}) {
  const [task, setTask] = useState(initialTask);
  const [title, setTitle] = useState(initialTask.title);
  const [description, setDescription] = useState(initialTask.description);
  const [view, setView] = useState<'edit' | 'preview'>('edit');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [exportOpen, setExportOpen] = useState(false);
  const [clipboardFallback, setClipboardFallback] = useState('');
  const [dropActive, setDropActive] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const disabled = busy || uploading;
  const dirty = title !== task.title || description !== task.description;

  function close() {
    if (disabled) return;
    if (!dirty || window.confirm('Закрыть задачу без сохранения текста?')) onClose();
  }

  async function runAction(action: () => Promise<void>) {
    if (disabled) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function saveText() {
    if (!dirty) return;
    const saved = await save<Task>(`/tasks/${task.id}`, 'PATCH', { title, description });
    setTask(saved);
    setTitle(saved.title);
    setDescription(saved.description);
    onChange();
  }

  async function addFiles(files: File[]) {
    if (!files.length || disabled) return;
    setUploading(true);
    setError('');
    setNotice('');
    try {
      setTask(await upload(task.id, files));
      onChange();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setUploading(false);
    }
  }

  return (
    <Modal
      wide
      title="Задача"
      onClose={close}
      actions={(
        <button
          type="button"
          className="button secondary"
          aria-expanded={exportOpen}
          disabled={disabled || !title.trim()}
          onClick={() => {
            if (exportOpen) {
              setExportOpen(false);
            } else {
              void runAction(async () => {
                await saveText();
                setExportOpen(true);
              });
            }
          }}
        >
          <Download size={16} /> Экспорт <ChevronDown size={14} />
        </button>
      )}
    >
      <div className="task-modal-content">
        {exportOpen && (
          <section className="export-panel" aria-label="Форматы экспорта">
            <button className="button secondary" disabled={disabled} onClick={() => {
              void runAction(async () => {
                await saveText();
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
            <button className="button secondary" disabled={disabled} onClick={() => {
              void runAction(async () => {
                await saveText();
                const link = document.createElement('a');
                link.href = `/api/tasks/${task.id}/export/zip`;
                link.download = '';
                link.click();
              });
            }}><Download size={16} /> Скачать ZIP с вложениями</button>
            {clipboardFallback && <textarea className="clipboard-fallback" rows={5} value={clipboardFallback} readOnly aria-label="Markdown для копирования" onFocus={(event) => event.target.select()} />}
          </section>
        )}
        <form className="task-fields" onSubmit={(event) => {
          event.preventDefault();
          void runAction(async () => { await saveText(); setNotice('Задача сохранена.'); });
        }}>
          <label className="task-title-label">
            Название
            <input className="task-title-input" value={title} disabled={disabled} maxLength={180} required onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label className="move-field">
            Колонка
            <select value={task.columnId} disabled={disabled} onChange={(event) => {
              const columnId = event.target.value;
              void runAction(async () => {
                setTask(await save<Task>(`/tasks/${task.id}/position`, 'PATCH', { columnId, beforeId: null }));
                onChange();
              });
            }}>
              {columns.map((column) => <option key={column.id} value={column.id}>{column.name}</option>)}
            </select>
          </label>
          <div className="description-header">
            <label htmlFor="task-description">Описание</label>
            <div className="segmented" role="group" aria-label="Режим описания">
              <button type="button" aria-pressed={view === 'edit'} onClick={() => setView('edit')}>Текст</button>
              <button type="button" aria-pressed={view === 'preview'} onClick={() => setView('preview')}>Просмотр</button>
            </div>
          </div>
          {view === 'edit'
            ? <textarea id="task-description" rows={5} disabled={disabled} maxLength={100000} value={description} placeholder="Что нужно сделать?" onChange={(event) => setDescription(event.target.value)} />
            : <div className="markdown" id="task-description">{description.trim() ? <ReactMarkdown skipHtml components={{
              a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
              img: ({ alt }) => <span>{alt}</span>,
            }}>{description}</ReactMarkdown> : <p>Описание пока пустое.</p>}</div>}
          <div className="task-save-row">
            <button className="button primary" disabled={disabled || !dirty || !title.trim()}>Сохранить</button>
          </div>
        </form>

        <section className="attachments">
          <div className="attachments-header">
            <h3>Вложения <span>{task.attachments.length || ''}</span></h3>
            <button className="button secondary" disabled={disabled} onClick={() => fileInput.current?.click()}>
              <Paperclip size={16} /> Добавить файлы
            </button>
            <input type="file" ref={fileInput} accept="image/*,video/*,audio/*" multiple hidden onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              void addFiles(files);
            }} />
          </div>
          {task.attachments.length > 0 && <div className="attachment-grid">
            {task.attachments.map((item) => (
              <AttachmentCard key={item.id} file={item} disabled={disabled} onCaption={(caption) => {
                void runAction(async () => {
                  setTask(await save<Task>(`/attachments/${item.id}`, 'PATCH', { caption }));
                });
              }} onRemove={() => {
                if (!window.confirm(`Удалить вложение «${item.filename}»?`)) return;
                void runAction(async () => {
                  await removeAttachment(item.id);
                  setTask(await get<Task>(`/tasks/${task.id}`));
                  onChange();
                });
              }} />
            ))}
          </div>}
          <div
            className={`file-drop${dropActive ? ' file-drop-active' : ''}`}
            onDragOver={(event) => {
              if (disabled || !event.dataTransfer.types.includes('Files')) return;
              event.preventDefault();
              setDropActive(true);
            }}
            onDragLeave={() => setDropActive(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDropActive(false);
              void addFiles(Array.from(event.dataTransfer.files));
            }}
          >
            <Upload size={17} aria-hidden="true" />
            {uploading ? 'Загружаю файлы…' : 'Перетащите сюда фото, видео или аудио'}
          </div>
        </section>
        <ErrorMessage text={error} />
        {notice && <p className="success" role="status">{notice}</p>}
      </div>
    </Modal>
  );
}

function AttachmentCard({ file, disabled, onCaption, onRemove }: {
  file: Attachment;
  disabled: boolean;
  onCaption: (caption: string) => void;
  onRemove: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [caption, setCaption] = useState(file.caption);
  const [previewError, setPreviewError] = useState(false);
  const url = `/api/attachments/${file.id}`;
  const image = file.mime.startsWith('image/');
  const video = file.mime.startsWith('video/');
  const FileType = image ? FileImage : video ? FileVideo : FileAudio;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!disabled) {
      onCaption(caption);
      setEditing(false);
    }
  }

  return (
    <article className="attachment-card">
      <div className={`media-preview${!image && !video ? ' audio-preview' : ''}`}>
        {previewError ? <FileType size={28} aria-label="Предпросмотр недоступен" />
          : image ? <a href={url} target="_blank" rel="noreferrer"><img src={url} alt={file.caption || file.filename} loading="lazy" onError={() => setPreviewError(true)} /></a>
          : video ? <video src={url} controls preload="metadata" aria-label={file.filename} onError={() => setPreviewError(true)} />
          : <audio src={url} controls preload="metadata" aria-label={file.filename} onError={() => setPreviewError(true)} />}
      </div>
      <div className="attachment-description">
        <div className="attachment-title">
          <span title={file.filename}>{file.filename}</span>
          <a className="icon-button" href={`${url}?download=1`} aria-label={`Скачать ${file.filename}`}><Download size={15} /></a>
          <button className="icon-button" type="button" disabled={disabled} aria-label={`Подпись к файлу ${file.filename}`} onClick={() => { setCaption(file.caption); setEditing(true); }}><Pencil size={14} /></button>
          <button className="icon-button danger" type="button" disabled={disabled} aria-label={`Удалить ${file.filename}`} onClick={onRemove}><Trash2 size={15} /></button>
        </div>
        {previewError && <p>Оригинал доступен для скачивания.</p>}
        {editing ? (
          <form className="caption-form" onSubmit={submit}>
            <input value={caption} maxLength={500} autoFocus onChange={(event) => setCaption(event.target.value)} aria-label="Подпись к вложению" />
            <button className="button secondary" disabled={disabled}>Сохранить</button>
          </form>
        ) : file.caption && <p>{file.caption}</p>}
      </div>
    </article>
  );
}
