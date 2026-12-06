import { useState, type FormEvent } from 'react';
import { agentNames, chooseCodeDirectory, colors, errorMessage, removeProject, save, type AgentProvider, type Project, type ProjectFields } from './api';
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
  const [provider, setProvider] = useState<AgentProvider | ''>(project?.agent?.provider ?? '');
  const [codeDirectory, setCodeDirectory] = useState(project?.codeDirectory ?? '');
  const [picking, setPicking] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || picking) return;
    setBusy(true);
    setError('');
    try {
      const agent = provider ? { provider } : null;
      const fields = { ...draft, agent, codeDirectory: codeDirectory.trim() || null };
      const result = await save<Project>(project ? `/projects/${project.id}` : '/projects', project ? 'PATCH' : 'POST', fields);
      onSaved(result);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function pickFolder() {
    if (busy || picking) return;
    setPicking(true);
    setError('');
    try {
      const directory = await chooseCodeDirectory();
      if (directory) setCodeDirectory(directory);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPicking(false);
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
    <Modal title={project ? 'Настройки проекта' : 'Новый проект'} onClose={() => { if (!busy && !picking) onClose(); }}>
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
        <div className="agent-settings">
          <label>Папка проекта<input required={Boolean(provider)} value={codeDirectory} placeholder="/Users/…/Projects/…"
            disabled={busy || picking} onChange={(event) => setCodeDirectory(event.target.value)} /></label>
          <button type="button" className="button secondary" disabled={busy || picking} onClick={() => { void pickFolder(); }}>
            {picking ? 'Выбор папки…' : 'Выбрать папку'}
          </button>
          <p>Сохранённая папка связывает доску с проектом в Codex и Claude Code через MCP.</p>
          <label>Автозапуск<select value={provider} disabled={busy || picking}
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
            <button type="button" className="button quiet delete-action" disabled={busy || picking} onClick={() => {
              setError('');
              setConfirmDelete(true);
            }}>Удалить проект</button>
          )}
          <button type="button" className="button secondary" onClick={onClose} disabled={busy || picking}>Отмена</button>
          <button className="button primary" disabled={busy || picking || !draft.name.trim() || Boolean(provider && !codeDirectory.trim())}>{project ? 'Сохранить' : 'Создать проект'}</button>
        </div>
      </form>
    </Modal>
  );
}
