import { memo, useEffect, useState } from 'react';
import { ArrowRight, CalendarPlus, Check, ChevronRight, History, Link2, Paperclip, Search, X } from 'lucide-react';
import { priorityLabels, agentStates, errorMessage, get, stateLabels, type Board, type SearchResult, type TaskSummary } from './api';
import { TaskTimestamp } from './task';
import { ErrorMessage } from './shared';
import './board-work.css';

export const emptyFilters = { assignee: '', tag: '', columnId: '', state: '' };
type Filters = typeof emptyFilters;
type OpenTask = (id: string) => void;

export function filterQuery(filters: Filters) {
  return new URLSearchParams(Object.entries(filters).filter(([, value]) => value)).toString();
}

export function BoardTools({ board, filters, onChange, openTask }: {
  board: Board;
  filters: Filters;
  onChange: (filters: Filters) => void;
  openTask: OpenTask;
}) {
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [results, setResults] = useState<SearchResult[]>();
  const query = input.trim();
  const params = filterQuery(filters);
  const projectId = board.project.id;

  useEffect(() => {
    if (!query) return;
    let current = true;
    const timer = window.setTimeout(() => {
      void get<SearchResult[]>(`/projects/${projectId}/search?q=${encodeURIComponent(query)}&limit=20&${params}`)
        .then((value) => { if (current) { setResults(value); setError(''); } })
        .catch((reason) => { if (current) setError(errorMessage(reason)); });
    }, 180);
    return () => { current = false; window.clearTimeout(timer); };
  }, [query, params, projectId, board.revision]);

  function search(value: string) {
    setInput(value);
    if (query !== value.trim()) { setResults(undefined); setError(''); }
  }

  function select(name: keyof Filters, value: string) {
    setResults(undefined);
    onChange({ ...filters, [name]: value });
  }

  return (
    <>
      <div className="board-tools" role="search">
        <label className="board-search">
          <Search size={16} aria-hidden="true" />
          <input type="search" aria-label="Поиск по задачам" value={input} maxLength={200}
            onChange={(event) => search(event.target.value)} placeholder="Номер, название, описание или запись" />
        </label>
        <select aria-label="Исполнитель" value={filters.assignee} onChange={(event) => select('assignee', event.target.value)}>
          <option value="">Все исполнители</option>
          <option value="none">Не назначен</option>
          {board.assignees.map((name) => <option key={name}>{name}</option>)}
        </select>
        <select aria-label="Тег" value={filters.tag} onChange={(event) => select('tag', event.target.value)}>
          <option value="">Все теги</option>
          {board.tags.map((tag) => <option key={tag}>{tag}</option>)}
        </select>
        <select aria-label="Колонка" value={filters.columnId} onChange={(event) => select('columnId', event.target.value)}>
          <option value="">Все колонки</option>
          {board.columns.map((column) => <option key={column.id} value={column.id}>{column.name}</option>)}
        </select>
        <select aria-label="Состояние" value={filters.state} onChange={(event) => select('state', event.target.value)}>
          <option value="">Все состояния</option>
          {Object.entries(stateLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        </select>
        {(params || query) && (
          <button className="button quiet" onClick={() => { search(''); onChange(emptyFilters); }}><X size={15} /> Сбросить</button>
        )}
      </div>
      {query && (
        <section aria-label="Результаты поиска" className="search-results" aria-live="polite">
          <ErrorMessage text={error} />
          {!error && !results && <p className="loading">Ищу…</p>}
          {results?.length === 0 && <p className="loading">Ничего не найдено. Попробуйте другой запрос или измените фильтры.</p>}
          {results?.length === 20 && <p className="loading">Показаны первые 20 совпадений.</p>}
          {results?.map((task) => (
            <button key={task.id} className="search-result" onClick={() => openTask(task.id)}>
              <span className="board-meta">{task.number} · {board.columns.find((column) => column.id === task.columnId)?.name} · {task.assignee || 'Не назначен'}</span>
              <strong><Match text={task.title} query={query} /></strong>
              {task.snippet && task.snippet !== task.title && <span><Match text={task.snippet} query={query} /></span>}
            </button>
          ))}
        </section>
      )}
    </>
  );
}

function Match({ text, query }: { text: string; query: string }) {
  const index = text.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0) return text;
  return <>{text.slice(0, index)}<mark>{text.slice(index, index + query.length)}</mark>{text.slice(index + query.length)}</>;
}

const shortTime = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function State({ task }: { task: TaskSummary }) {
  const ready = task.state === 'waiting' && task.ready;
  return <span className={`work-state work-${ready ? 'ready' : task.state}`}>
    {ready ? 'Дождалась' : stateLabels[task.state]}
  </span>;
}

function waitingFor(task: TaskSummary) {
  const wait = task.wait;
  if (task.state !== 'waiting' || !wait) return '';
  const subject = {
    task: 'Задача', release: 'Выпуск', date: 'Дата', person: 'Человек', owner: 'Владелец',
  }[wait.type];
  const target = wait.type === 'date' ? wait.target.split('-').reverse().join('.') : wait.target;
  const asked = wait.type === 'person' || wait.type === 'owner' ? (wait.asked ? ' · спрошен' : ' · не спрошен') : '';
  return `${subject}${target ? ' ' + target : ''}${asked}`;
}

export const CardContent = memo(function CardContent({ item }: { item: TaskSummary }) {
  const waiting = waitingFor(item);
  return (
    <>
      <span className="task-number-line">
        <span className="task-number">{item.number}</span>
        <State task={item} />
        {item.stateSince && item.state !== 'free' && <span className="state-since">с {shortTime.format(item.stateSince)}</span>}
      </span>
      <span className="task-card-content">
        <span>{item.title}</span>
        {item.agentState && <span className={`task-agent-state state-${item.agentState}`}>{agentStates[item.agentState]}</span>}
        {item.attachmentCount > 0 && <span className="task-files" aria-label={`Вложения: ${item.attachmentCount}`}><Paperclip size={14} />{item.attachmentCount}</span>}
      </span>
      {item.photoId && <img key={item.photoId} className="task-thumbnail" src={`/api/attachments/${item.photoId}/thumbnail`}
        alt="" width={72} height={54} loading="lazy" decoding="async" draggable={false}
        onError={(event) => { event.currentTarget.hidden = true; }} />}
      <span className="task-owner-line">
        <span className={item.assignee ? 'task-lead' : 'task-vacant'}>{item.assignee || 'Не назначен'}</span>
        {item.tags.length > 0 && <span className="task-tag" title={item.tags[0]}><span>{item.tags[0]}</span></span>}
        {item.tags.length > 1 && <span className="task-tag" title={item.tags.slice(1).join(', ')}>+{item.tags.length - 1}</span>}
      </span>
      {item.priority !== 'normal' && <span className={'task-priority priority-'+item.priority}>{priorityLabels[item.priority]}</span>}
      {item.notBefore && <span className="task-activity">Не раньше {item.notBefore.split('-').reverse().join('.')}</span>}
      {waiting && <span className="task-activity">{waiting}</span>}
      {item.now && <span className="task-activity"><b>Сейчас</b> {item.now}</span>}
      {item.next && <span className="task-activity"><b>Дальше</b> {item.next}</span>}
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
    </>
  );
});

export function CopyLink({ number, projectId }: { number: string; projectId: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy() {
    const link = new URL(`/projects/${projectId}`, location.origin);
    link.searchParams.set('task', number);
    try {
      await navigator.clipboard.writeText(link.href);
      setCopied(true);
    } catch {
      window.prompt('Скопируйте ссылку на задачу', link.href);
    }
  }

  return (
    <button className="copy-task-link icon-button" onClick={() => { void copy(); }} title={copied ? 'Скопировано' : 'Скопировать ссылку'}
      aria-label={copied ? 'Скопировано' : `Скопировать ссылку на ${number}`}>
      {copied ? <Check size={15} /> : <Link2 size={15} />}
    </button>
  );
}

function QueueItem({ task, column, openTask, owner }: { task: TaskSummary; column: string; openTask: OpenTask; owner: boolean }) {
  return (
    <button className="queue-task" onClick={() => openTask(task.id)}>
      <span className="board-meta">
        {task.number} · {column}
        {owner && <span className="queue-assignee">{task.assignee || 'Не назначен'}</span>}
      </span>
      <span className="queue-title">{task.title}</span>
      <State task={task} />
      <span className="board-meta">
        {waitingFor(task) || task.now || task.next}
        {task.stateSince && task.state !== 'free' && <span className="queue-since">с {shortTime.format(task.stateSince)}</span>}
      </span>
      <ArrowRight size={15} aria-hidden="true" />
    </button>
  );
}

export function Sessions({ board, openTask, owner }: { board: Board; openTask: OpenTask; owner: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(timer);
  }, []);

  const tasks = board.columns.flatMap((column) => {
    if (owner) return column.tasks;
    if (column.done || column.name === 'Готово') return [];
    if (column.name === 'На проверке') return column.tasks.filter((task) => task.state !== 'free');
    return column.tasks;
  });
  const columns = new Map(board.columns.map((column) => [column.id, column.name]));
  const queueItem = (task: TaskSummary) => (
    <QueueItem key={task.id} task={task} openTask={openTask} column={columns.get(task.columnId)!} owner={owner} />
  );

  if (owner) {
    const pending = tasks.filter((task) => task.ownerPending);
    return (
      <section className="session-list" aria-label="Ждёт владельца">
        {pending.length ? pending.map(queueItem) : <p className="loading">Сейчас ни одна задача не ждёт владельца.</p>}
      </section>
    );
  }

  const sessions = new Map<string, TaskSummary[]>();
  for (const task of tasks) {
    if (!task.assignee) continue;
    if (!sessions.has(task.assignee)) sessions.set(task.assignee, []);
    sessions.get(task.assignee)!.push(task);
  }
  const stale = (task: TaskSummary) => task.state === 'doing' && (task.updatedAt ?? task.stateSince ?? now) < now - 86_400_000;
  return (
    <section className="session-list" aria-label="Кто чем занят">
      {sessions.size === 0 && <p className="loading">Пока нет назначенных задач. Укажите исполнителя в карточке.</p>}
      {Array.from(sessions).sort(([a], [b]) => a.localeCompare(b, 'ru', { numeric: true })).map(([name, queue]) => {
        const current = queue.find(stale) ?? queue.find((task) => task.state === 'doing') ?? queue.find((task) => task.state === 'waiting') ?? queue[0];
        return (
          <details key={name} className="session">
            <summary className={`session-summary${stale(current) ? ' is-stale' : ''}`}>
              <span className="session-name"><ChevronRight size={17} /><strong>{name}</strong><span className="column-count">{queue.length}</span></span>
              <span><span className="task-number">{current.number}</span> {current.title}</span>
              <span><State task={current} /> {current.now || waitingFor(current)}</span>
              <span className="board-meta">
                {current.stateSince && `с ${shortTime.format(current.stateSince)}`}
                {stale(current) && <strong>Нет новостей больше суток</strong>}
              </span>
            </summary>
            {queue.map(queueItem)}
          </details>
        );
      })}
    </section>
  );
}
