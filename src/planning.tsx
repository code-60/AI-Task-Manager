import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, DatabaseBackup, Pencil, Plus } from 'lucide-react';
import { ideaStatuses, resources, type Allocation, type BackupStatus, type Idea, type Plan, type Resource } from '../shared/planning';
import { errorMessage, get, save } from './api';
import { ErrorMessage, Modal } from './shared';
import './planning.css';

const time = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

type Editor =
  | { action: 'createIdea' }
  | { action: 'editIdea' | 'createTask'; idea: Idea }
  | { action: 'join'; resource: Resource }
  | { action: 'leave'; entry: Allocation };

interface Props {
  projectId: string;
  tab: 'ideas' | 'resources';
  onOpenTask: (id: string) => void;
  onChange: () => void;
}

export default function Planning({ projectId, tab, onOpenTask, onChange }: Props) {
  const [plan, setPlan] = useState<Plan>();
  const [backup, setBackup] = useState<BackupStatus>();
  const [editor, setEditor] = useState<Editor>();
  const [error, setError] = useState('');
  const path = `/projects/${projectId}/planning`;
  const sequence = useRef(0);
  const linkedId = new URLSearchParams(location.search).get('idea');
  const linked = tab === 'ideas' && plan?.ideas.some((idea) => idea.id === linkedId);

  useEffect(() => {
    if (linked) document.getElementById(`idea-${linkedId}`)?.scrollIntoView({ block: 'center' });
  }, [linked, linkedId]);

  useEffect(() => {
    async function read() {
      if (document.hidden) return;
      const request = ++sequence.current;
      try {
        const [value, snapshot] = await Promise.all([
          get<Plan>(path),
          tab === 'resources' ? get<BackupStatus>('/backups').catch(() => undefined) : undefined,
        ]);
        if (request !== sequence.current) return;
        setPlan(value);
        setBackup(snapshot);
        setError('');
      } catch (reason) {
        if (request === sequence.current) setError(errorMessage(reason));
      }
    }
    void read();
    const timer = window.setInterval(read, 5000);
    document.addEventListener('visibilitychange', read);
    return () => {
      sequence.current++;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
    };
  }, [path, tab]);

  async function commit(fields: object) {
    const result = await save<Plan>(path, 'POST', fields);
    sequence.current++;
    setPlan(result);
    setError('');
    setEditor(undefined);
    if (result.createdTaskId) {
      onChange();
      onOpenTask(result.createdTaskId);
    }
  }

  return (
    <section className="planning">
      <ErrorMessage text={error} />
      {!plan && !error && <p className="loading" role="status">Загрузка…</p>}
      {plan && (tab === 'ideas'
        ? <Ideas ideas={plan.ideas} linkedId={linkedId} edit={setEditor} onOpenTask={onOpenTask} />
        : <Resources plan={plan} backup={backup} edit={setEditor} />)}
      {editor && <PlanningEditor editor={editor} commit={commit} close={() => setEditor(undefined)} />}
    </section>
  );
}

type Edit = (editor: Editor) => void;

function Ideas({ ideas, linkedId, edit, onOpenTask }: {
  ideas: Idea[]; linkedId: string | null; edit: Edit; onOpenTask: Props['onOpenTask'];
}) {
  const tasks = ideas.flatMap((idea) => idea.tasks);
  return (
    <>
      <header className="plan-heading">
        <p>{ideas.length ? `Идей · ${ideas.length}` : 'Здесь можно обсудить замысел до начала работы.'}
          {!!tasks.length && ` · Готово задач из идей — ${tasks.filter((t) => t.done).length} из ${tasks.length}`}</p>
        <button className="button primary" onClick={() => edit({ action: 'createIdea' })}><Plus size={16} /> Новая идея</button>
      </header>
      {linkedId && !ideas.some((idea) => idea.id === linkedId) && <p className="loading">Идея по этой ссылке не найдена.</p>}
      <div className="plan-grid">
        {ideas.map((idea) => (
          <article className={`plan-panel${linkedId === idea.id ? ' plan-linked' : ''}`} id={`idea-${idea.id}`} key={idea.id}>
            <header className="plan-heading">
              <span className={`plan-state ${idea.status}`}>{ideaStatuses[idea.status]}</span>
              <small>{time.format(idea.updatedAt)}</small>
              <button className="icon-button" aria-label={`Изменить идею «${idea.title}»`}
                onClick={() => edit({ action: 'editIdea', idea })}><Pencil size={16} /></button>
            </header>
            <h2>{idea.title}</h2>
            {idea.description && <p className="idea-copy">{idea.description}</p>}
            {idea.reason && <p className="idea-reason">{idea.reason}</p>}
            {!!idea.tasks.length && (
              <div className="idea-tasks">
                <strong>Что вошло · {idea.tasks.filter((task) => task.done).length} из {idea.tasks.length}</strong>
                {idea.tasks.map((task) => (
                  <button key={task.id} onClick={() => onOpenTask(task.id)}>
                    <span>{task.number} · {task.title}</span>
                    <small>{task.done && <Check size={14} />} {task.columnName}{task.archived && ' · Архив'}</small>
                  </button>
                ))}
              </div>
            )}
            <button className="button secondary" onClick={() => edit({ action: 'createTask', idea })}>
              <Plus size={15} /> {idea.tasks.length ? 'Ещё одна задача' : 'Создать задачу'}
            </button>
          </article>
        ))}
      </div>
    </>
  );
}

function Resources({ plan, backup, edit }: { plan: Plan; backup?: BackupStatus; edit: Edit }) {
  const { heavy } = plan;
  return (
    <>
      <div className="plan-grid">
        <article className="plan-panel">
          <header className="plan-heading">
            <h2>Тяжёлая сборка</h2>
            <span className={`plan-state ${heavy.state}`}>
              {{ unconfigured: 'Не настроено', unavailable: 'Нет данных', free: 'Свободно', held: 'Занято' }[heavy.state]}
            </span>
          </header>
          {heavy.state === 'unconfigured' && <p>Укажите путь к папке heavy.lock в настройках проекта.</p>}
          {heavy.state === 'unavailable' && <p>Проверьте путь к heavy.lock и доступ к родительской папке.</p>}
          {heavy.state === 'held' && (
            <div className="plan-person">
              <strong>{heavy.session || 'Сессия не указана'}</strong>
              {heavy.reason && <p>{heavy.reason}</p>}
              {heavy.since && <small>Занято с {time.format(heavy.since)}</small>}
            </div>
          )}
          <small>Доска только читает heavy.lock. Очерёдностью управляют скрипты сборки.</small>
        </article>
        {(Object.keys(resources) as Resource[]).map((resource) => {
          const queue = plan.queue.filter((entry) => entry.resource === resource);
          return (
            <article className="plan-panel" key={resource}>
              <header className="plan-heading">
                <h2>{resources[resource]}</h2>
                <span className={`plan-state ${queue.length ? 'held' : 'free'}`}>{queue.length ? 'Занято' : 'Свободно'}</span>
              </header>
              {queue.map((entry, index) => (
                <div key={entry.id} className="plan-heading plan-queue">
                  <div className="plan-person">
                    <strong>{index ? `${index}. ` : ''}{entry.session}</strong>
                    <p>{entry.reason}</p>
                    <small>{entry.acquiredAt !== null ? `Занято с ${time.format(entry.acquiredAt)}`
                      : `${index === 1 ? 'Следующая' : 'В очереди'} с ${time.format(entry.createdAt)}`}</small>
                  </div>
                  <button className="button quiet" onClick={() => edit({ action: 'leave', entry })}>
                    {index ? 'Снять заявку' : 'Освободить'}
                  </button>
                </div>
              ))}
              <button className="button secondary" onClick={() => edit({ action: 'join', resource })}>
                <Plus size={15} /> {queue.length ? 'Встать в очередь' : 'Занять'}
              </button>
            </article>
          );
        })}
      </div>
      <p className="backup-status" role="status">
        <DatabaseBackup size={16} />
        {!backup && 'Статус резервных копий недоступен'}
        {backup?.state === 'pending' && 'Ожидание ежедневной копии'}
        {backup?.state === 'running' && 'Создаётся и проверяется резервная копия'}
        {backup?.state === 'error' && 'Не удалось проверить резервную копию. Новая попытка через 15 минут.'}
        {backup?.state === 'ok' && backup.verifiedAt &&
          `Восстановление проверено · ${time.format(backup.verifiedAt)} · База и вложения (${backup.files})`}
      </p>
    </>
  );
}

function PlanningEditor({ editor, commit, close }: {
  editor: Editor; commit: (fields: object) => Promise<void>; close: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const idea = 'idea' in editor ? editor.idea : undefined;
  const [status, setStatus] = useState(idea?.status ?? 'discussion');
  const title = editor.action === 'join' ? resources[editor.resource]
    : editor.action === 'leave' ? resources[editor.entry.resource]
    : editor.action === 'createIdea' ? 'Новая идея' : editor.action === 'editIdea' ? 'Изменить идею' : 'Задача из идеи';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    try {
      await commit({
        action: editor.action, ...fields,
        ...(idea && { id: idea.id, version: idea.version }),
        ...(editor.action === 'join' && { resource: editor.resource }),
        ...(editor.action === 'leave' && { id: editor.entry.id }),
      });
    } catch (reason) {
      setError(errorMessage(reason));
      setBusy(false);
    }
  }

  return (
    <Modal title={title} onClose={() => { if (!busy) close(); }}>
      <form className="editor-form plan-form" onSubmit={submit}>
        {editor.action === 'leave'
          ? <p>Снять заявку сессии «{editor.entry.session}»? Ресурс перейдёт следующей сессии, если он занят этой заявкой.</p>
          : editor.action === 'join' ? (
            <>
              <label>Сессия<input name="session" maxLength={100} autoFocus required /></label>
              <label>Зачем нужен ресурс<input name="reason" maxLength={500} required /></label>
            </>
          ) : (
            <>
              <label>Название<input name="title" defaultValue={idea?.title} maxLength={180} autoFocus required /></label>
              {editor.action === 'createTask'
                ? <p>Задача появится в «Планировании» с описанием и ссылкой на исходную идею.</p>
                : (
                  <>
                    <label>Описание<textarea name="description" rows={5} defaultValue={idea?.description} maxLength={100000} /></label>
                    <label>Состояние
                      <select name="status" value={status} onChange={(event) => setStatus(event.target.value as Idea['status'])}>
                        {Object.entries(ideaStatuses).map(([key, name]) => <option value={key} key={key}>{name}</option>)}
                      </select>
                    </label>
                    <label>{status === 'rejected' ? 'Причина отказа' : 'Комментарий'}
                      <textarea name="reason" rows={2} defaultValue={idea?.reason} maxLength={2000} required={status === 'rejected'} />
                    </label>
                  </>
                )}
            </>
          )}
        <ErrorMessage text={error} />
        <div className="form-actions">
          <button type="button" className="button secondary" onClick={close} disabled={busy}>Отмена</button>
          <button className="button primary" disabled={busy}>
            {editor.action === 'createTask' ? 'Создать задачу' : editor.action === 'leave' ? 'Снять заявку'
              : editor.action === 'join' ? 'Подать заявку' : 'Сохранить'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
