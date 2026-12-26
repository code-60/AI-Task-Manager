import { useState, type FormEvent } from 'react';
import { FolderPlus, X } from 'lucide-react';
import { agentNames, chooseCodeDirectory, chooseDesignFile, colors, errorMessage, removeProject, save, type AgentProvider, type Project, type ProjectFields } from './api';
import { ErrorMessage, Modal } from './shared';

export function ProjectEditor({ project, onClose, onSaved, onDeleted }: {
  project?: ProjectFields & { id: string };
  onClose: () => void;
  onSaved: (project: ProjectFields & { id: string }) => void;
  onDeleted?: () => void;
}) {
  const [draft, setDraft] = useState<ProjectFields>(() => project ?? { name: '', description: '', color: 'clay' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [reviewers, setReviewers] = useState(project?.reviewers?.join(', ') ?? '');
  const [provider, setProvider] = useState<AgentProvider | ''>(project?.agent?.provider ?? '');
  const [folders, setFolders] = useState(project?.attachmentDirectories ?? []);
  const [codeDirectory, setCodeDirectory] = useState(project?.codeDirectory ?? '');
  const [editingDesignPath, setEditingDesignPath] = useState(false);
  const [picking, setPicking] = useState<'folder' | 'design' | 'attachments' | null>(null);
  const locked = busy || picking !== null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (locked) return;
    setBusy(true);
    setError('');
    try {
      const agent = provider === (project?.agent?.provider ?? '') ? undefined : provider ? { provider } : null;
      const designFile = draft.designFile?.trim() || null;
      const paths = folders.map((path) => path.trim()).filter(Boolean);
      const fields = {
        ...draft, reviewers:reviewers.split(/[,\n]/).map((item) => item.trim()).filter(Boolean), agent,
        attachmentDirectories: JSON.stringify(paths) === JSON.stringify(project?.attachmentDirectories ?? []) ? undefined : paths,
        codeDirectory:codeDirectory === (project?.codeDirectory ?? '') ? undefined : codeDirectory.trim() || null,
        designFile: designFile === project?.designFile ? undefined : designFile,
      };
      const result = await save<Project>(project ? `/projects/${project.id}` : '/projects', project ? 'PATCH' : 'POST', fields);
      onSaved(result);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function pickPath(kind: 'folder' | 'design' | 'attachments') {
    if (locked) return;
    setPicking(kind);
    setError('');
    try {
      if (kind === 'design') {
        const designFile = await chooseDesignFile();
        if (designFile) setDraft((current) => ({ ...current, designFile }));
      } else {
        const directory = await chooseCodeDirectory(kind);
        if (directory && kind === 'attachments') setFolders((items) => [...new Set([...items,directory])]);
        else if (directory) setCodeDirectory(directory);
      }
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPicking(null);
    }
  }

  async function deleteProject(event: FormEvent) {
    event.preventDefault();
    if (!project || !onDeleted || busy) return;
    setBusy(true);
    setError('');
    try {
      await removeProject(project.id);
      onDeleted();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  function cancelDelete() {
    if (busy) return;
    setConfirmDelete(false);
    setError('');
  }

  if (project && confirmDelete) {
    return (
      <Modal title="Удалить проект?" onClose={cancelDelete}>
        <form className="editor-form project-delete-confirmation" onSubmit={deleteProject}>
          <p>Проект <strong>«{project.name}»</strong>, все его карточки, архив, заметки и вложения будут удалены окончательно.</p>
          <ErrorMessage text={error} />
          <div className="form-actions">
            <button type="button" className="button secondary" autoFocus onClick={cancelDelete} disabled={busy}>Отмена</button>
            <button className="button danger-confirm" disabled={busy}>{busy ? 'Удаляю…' : 'Удалить проект'}</button>
          </div>
        </form>
      </Modal>
    );
  }

  return (
    <Modal title={project ? 'Настройки проекта' : 'Новый проект'} onClose={() => { if (!locked) onClose(); }}>
      <form className="editor-form" onSubmit={submit}>
        <label>Название<input autoFocus required value={draft.name} maxLength={100} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
        <label>Описание<textarea value={draft.description} maxLength={500} rows={3} onChange={(event) => setDraft({ ...draft, description: event.target.value })} /></label>
        <fieldset>
          <legend>Цвет проекта</legend>
          <div className="swatches">
            {colors.map((color) => (
              <label key={color.value} className={`swatch tone-${color.value}`} title={color.name}>
                <input type="radio" name="project-color" value={color.value} checked={draft.color === color.value} aria-label={color.name} onChange={() => setDraft({ ...draft, color: color.value })} />
                <span />
              </label>
            ))}
          </div>
        </fieldset>
        <div className="project-path">
          <label htmlFor="design-file">Макет FigEditAI</label>
          <div className="design-file">
            <input id="design-file" placeholder="/Users/…/Макет.fig" disabled={locked}
              value={(editingDesignPath ? draft.designFile : draft.designFile?.split('/').pop()) ?? ''}
              title={draft.designFile ?? undefined}
              onFocus={() => setEditingDesignPath(true)} onBlur={() => setEditingDesignPath(false)}
              onChange={(event) => setDraft({ ...draft, designFile: event.target.value })} />
            {draft.designFile && (
              <button type="button" className="icon-button" aria-label="Отвязать макет" title="Отвязать макет" disabled={locked}
                onClick={() => setDraft({ ...draft, designFile: null })}><X size={16} /></button>
            )}
          </div>
          <button type="button" className="button secondary" disabled={locked} onClick={() => { void pickPath('design'); }}>
            {picking === 'design' ? 'Выбор файла…' : 'Выбрать файл'}
          </button>
        </div>
        <details className="project-schedule">
          <summary>Пауза, архив и ресурсы</summary>
          <label>Работа на паузе до
            <input type="date" value={draft.pausedUntil ?? ''} onChange={(e) => setDraft({...draft,pausedUntil:e.target.value || null})} />
          </label>
          <p className="work-hint">Откладывает новые запуски и выдачу задач через MCP. Текущие запуски продолжатся.</p>
          <label>Архивировать «Готово» через столько дней
            <input type="number" min={1} max={36500} step={1} placeholder="Автоархив выключен" value={draft.autoArchiveDays ?? ''}
              onChange={(e) => setDraft({...draft,autoArchiveDays:e.target.value ? Number(e.target.value) : null})} />
          </label>
          <p className="work-hint">Оставьте пустым, чтобы выключить. Карточки можно вернуть из архива.</p>
          <label>Папка замка сборки
            <input value={draft.heavyLock ?? ''} placeholder="/…/heavy.lock" onChange={(e) => setDraft({...draft,heavyLock:e.target.value || null})} />
          </label>
          <p className="work-hint">Только чтение. Укажите полный путь до heavy.lock.</p>
        </details>
        <label>Кто может принимать задачи
          <input value={reviewers} placeholder="Имена через запятую" onChange={(e) => setReviewers(e.target.value)} />
        </label>
        <p className="work-hint">Список действует на доске и в MCP. Проверяется указанное имя, личность не подтверждается.</p>
        <div className="agent-settings">
          <div className="project-path">
            <label htmlFor="code-directory">Папка проекта</label>
            <input id="code-directory" required={Boolean(provider)} value={codeDirectory} placeholder="/Users/…/Projects/…"
              disabled={locked} onChange={(event) => setCodeDirectory(event.target.value)} />
            <button type="button" className="button secondary" disabled={locked} onClick={() => { void pickPath('folder'); }}>
              {picking === 'folder' ? 'Выбор папки…' : 'Выбрать папку'}
            </button>
          </div>
          <p>Сохранённая папка связывает доску с проектом в Codex и Claude Code через MCP.</p>
          <details className="project-schedule attachment-directories">
            <summary>Папки для вложений MCP · {folders.filter((path) => path.trim()).length}</summary>
            <p>Файлы проекта и его .claude/worktrees уже доступны. Добавьте папки вне проекта, из которых сессии смогут прикреплять файлы.</p>
            {folders.map((folder, index) => (
              <div className="design-file" key={index}>
                <input placeholder="Абсолютный путь к папке" aria-label={`Папка для вложений ${index + 1}`}
                  value={folder} title={folder} disabled={locked} autoFocus={!folder}
                  onChange={(event) => setFolders(folders.map((item,i) => i === index ? event.target.value : item))} />
                <button type="button" className="icon-button" disabled={locked} title="Убрать из списка" aria-label={`Убрать папку ${index + 1}`}
                  onClick={() => setFolders(folders.filter((_,i) => i !== index))}><X size={16} /></button>
              </div>
            ))}
            <div className="directory-buttons">
              <button type="button" className="button secondary" disabled={locked} onClick={() => void pickPath('attachments')}>
                <FolderPlus size={15} /> {picking === 'attachments' ? 'Выбор…' : 'Добавить папку'}
              </button>
              <button type="button" className="button quiet" disabled={locked} onClick={() => setFolders([...folders, ''])}>Ввести путь</button>
            </div>
          </details>
          <label>Автозапуск<select value={provider} disabled={locked}
            onChange={(event) => setProvider(event.target.value as AgentProvider | '')}>
            <option value="">Выключен</option>
            <option value="codex">{agentNames.codex}</option>
            <option value="claude">{agentNames.claude}</option>
          </select></label>
          {provider && <p>Новые карточки и черновики, перенесённые из «Планирования» в «К выполнению», запускаются автоматически.</p>}
        </div>
        <ErrorMessage text={error} />
        <div className="form-actions project-editor-actions">
          {project && onDeleted && (
            <button type="button" className="button quiet delete-action" disabled={locked} onClick={() => {
              setError('');
              setConfirmDelete(true);
            }}>Удалить проект</button>
          )}
          <button type="button" className="button secondary" onClick={onClose} disabled={locked}>Отмена</button>
          <button className="button primary" disabled={locked || !draft.name.trim() || Boolean(provider && !codeDirectory.trim())}>{project ? 'Сохранить' : 'Создать проект'}</button>
        </div>
      </form>
    </Modal>
  );
}
