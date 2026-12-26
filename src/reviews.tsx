import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { emptyCheck, kinds, platforms, results, stages, type Check, type Question, type ReviewData, type Statement } from '../shared/reviews';
import { get, type Attachment, type Board, type SearchResult, type Task } from './api';
import './reviews.css';

type Run = (body: Record<string, unknown>) => Promise<boolean>;
type Controls = { onAction: Run; ready: boolean };

const Drafts = createContext<(id: string, dirty: boolean) => void>(() => {});
function useDraft(dirty: boolean) {
  const id = useId();
  const track = useContext(Drafts);
  useEffect(() => {
    if (!dirty) return;
    track(id, true);
    return () => track(id, false);
  }, [id, dirty, track]);
}

const date = (time: number) => new Date(time).toLocaleString('ru-RU');
const by = (entry: { author: string | null; createdAt: number }) => `${entry.author || 'Автор не указан'} · ${date(entry.createdAt)}`;
const link = (number: string) => <a href={`?task=${encodeURIComponent(number.trim())}`} target="_blank" rel="noreferrer">{number}</a>;

function Field({ label, value, set, long, placeholder }: {
  label: string; value: string; set: (value: string) => void; long?: boolean; placeholder?: string;
}) {
  return <label>{label}
    {long ? <textarea rows={2} value={value} maxLength={8000} placeholder={placeholder} onChange={(event) => set(event.target.value)} />
      : <input value={value} maxLength={160} placeholder={placeholder} onChange={(event) => set(event.target.value)} />}
  </label>;
}

function Choice<T extends string>({ label, value, set, options }: {
  label: string; value: T; set: (value: T) => void; options: Record<T, string>;
}) {
  return <label>{label}<select value={value} onChange={(event) => set(event.target.value as T)}>
    {(Object.keys(options) as T[]).map((key) => <option key={key} value={key}>{options[key]}</option>)}
  </select></label>;
}

function SimilarTasks({ task, text }: { task: Task; text: string }) {
  const [matches, setMatches] = useState<SearchResult[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    let current = true;
    const terms = [...new Set((text + ' ' + task.title).toLowerCase().match(/[\p{L}\p{N}]{4,}/gu))].slice(0, 3);
    const timer = window.setTimeout(async () => {
      try {
        const found = await Promise.all((terms.length ? terms : [task.title]).map((term) =>
          get<SearchResult[]>(`/projects/${task.projectId}/search?q=${encodeURIComponent(term)}&limit=10`)));
        if (!current) return;
        const unique = new Map(found.flat().filter(({ id }) => id !== task.id).map((item) => [item.id, item]));
        const score = (item: SearchResult) => terms.filter((term) => item.title.toLowerCase().includes(term)).length;
        setMatches([...unique.values()].sort((a, b) => score(b) - score(a)).slice(0, 3));
        setError(false);
      } catch {
        if (current) setError(true);
      }
    }, 400);
    return () => { current = false; window.clearTimeout(timer); };
  }, [task.id, task.projectId, task.title, text]);

  if (error) return <small>Не удалось загрузить похожие задачи.</small>;
  return <div className="review-list">
    <small>{matches.length ? 'Похожие задачи' : 'Похожих задач не найдено'}</small>
    {matches.map((item) => <p key={item.id}>{link(item.number)} {item.title}</p>)}
  </div>;
}

function CheckEditor({ check, task, change, remove, ready, onAction }: Controls & {
  check: Check; task?: Task; change: (patch: Partial<Check>) => void; remove: () => void;
}) {
  const [expanded, setExpanded] = useState(check.result === 'failed' || !check.text);
  const images = task?.attachments.filter(({ mime }) => mime.startsWith('image/')) ?? [];
  const options = Object.fromEntries([['', 'Без снимка'], ...images.map((file) => [file.id, file.filename])]);
  function image(key: 'screenshot' | 'before' | 'after', label: string) {
    const id = check[key];
    return <div className="review-list">
      <Choice label={label} value={id} options={options} set={(value) => change({ [key]: value })} />
      {id && <a href={`/api/attachments/${id}`} target="_blank" rel="noreferrer">
        <img src={`/api/attachments/${id}/thumbnail`} loading="lazy" alt={label} />
      </a>}
    </div>;
  }
  return <section className={`review-box check-${check.result}`}>
    <div className="review-line">
      <button type="button" className="review-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <strong>{results[check.result]}</strong> {check.text || 'Новый пункт'}
      </button>
      <button type="button" className="icon-button danger" aria-label="Убрать пункт" onClick={remove}><X size={15} /></button>
    </div>
    {expanded && <>
      <Field label="Критерий" long value={check.text} set={(text) => change({ text })} />
      <Field label="На каких данных проверять" long value={check.data} set={(data) => change({ data })} />
      <div className="review-pair">
        <Choice label="Результат" options={results} value={check.result} set={(result) => change({ result })} />
        <Field label="Версия" value={check.buildVersion} set={(buildVersion) => change({ buildVersion })} />
        <Field label="Кто проверил" value={check.tester} set={(tester) => change({ tester })} />
        <Field label="Причина" long value={check.reason} set={(reason) => change({ reason })} />
      </div>
      {check.checkedAt && <small>Проверка · {date(check.checkedAt)}</small>}
      {images.length > 0 ? <>
        {image('screenshot', 'Снимок')}
        <div className="review-pair">{image('before', 'До')}{image('after', 'После')}</div>
      </> : <small>Для сравнения «до» и «после» сначала сохраните снимки в материалах.</small>}
      {check.result === 'failed' && <>
        <Field label="Шаги" long value={check.steps} set={(steps) => change({ steps })} />
        <Field label="Ожидалось" long value={check.expected} placeholder={check.text} set={(expected) => change({ expected })} />
        <Field label="Получилось" long value={check.actual} placeholder={check.reason} set={(actual) => change({ actual })} />
        {check.bug ? <p>Карточка ошибки {link(check.bug)}</p> : <>
          {task && <SimilarTasks task={task} text={check.text} />}
          <button className="button secondary" type="button" disabled={!ready} onClick={() => void onAction({ action: 'bug', checkId: check.id })}>
            <Plus size={15} /> Создать ошибку в планировании
          </button>
          {!ready && <small>Перед созданием ошибки сохраните изменения.</small>}
        </>}
      </>}
    </>}
  </section>;
}

function Records({ entries, replace }: { entries: Statement[]; replace?: (id: string) => void }) {
  return entries.map((entry) => <div className="review-list" key={entry.id}>
    <p>{entry.text}</p>
    <small>{entry.source === 'chat' && 'Ответ из чата · '}{by(entry)} · {entry.supersededAt ? `Заменено ${date(entry.supersededAt)}` : 'Действует'}</small>
    {replace && !entry.supersededAt && <button type="button" className="button secondary" onClick={() => replace(entry.id)}>Заменить</button>}
  </div>);
}

function Answer({ question, ready, onAction }: Controls & { question: Question }) {
  const [answer, setAnswer] = useState('');
  useDraft(Boolean(answer.trim()));
  async function submit(text: string, action = 'answer') {
    if (await onAction({ action, questionId: question.id, text })) setAnswer('');
  }
  return <section className="review-box">
    <p><strong>{question.text}</strong></p>
    <small>{by(question)}</small>
    <Records entries={question.answers} />
    <div className="review-line">
      {question.options.map((option, index) => <button type="button" className="button secondary" key={index} disabled={!ready}
        onClick={() => void submit(option)}>{option}</button>)}
    </div>
    <Field long label="Свой ответ" value={answer} set={setAnswer} />
    <div className="review-line">
      <button type="button" className="button secondary" disabled={!ready || !answer.trim()} onClick={() => void submit(answer)}>
        {question.answers.length ? 'Заменить ответ' : 'Ответить'}
      </button>
      {!question.answers.length && <button type="button" className="button secondary" disabled={!ready || !answer.trim()}
        onClick={() => void submit(answer, 'chatAnswer')}>Записать ответ из чата</button>}
    </div>
  </section>;
}

function Owner({ value, ready, onAction }: Controls & { value: ReviewData }) {
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState('');
  const [words, setWords] = useState('');
  const [replaces, setReplaces] = useState<string>();
  useDraft(Boolean(question.trim() || options.trim() || words.trim()));
  const pending = value.questions.filter((item) => !item.answers.length).length;
  return <details>
    <summary>Вопросы и слова владельца {pending > 0 && <span>{pending} без ответа</span>}</summary>
    <div className="review-list">
      {!ready && <small>Для записи вопросов и ответов сохраните карточку.</small>}
      {value.questions.map((item) => <Answer key={item.id} question={item} ready={ready} onAction={onAction} />)}
      <Field label="Вопрос владельцу" long value={question} set={setQuestion} />
      <Field label="Варианты ответа, каждый с новой строки" long value={options} set={setOptions} />
      <button className="button secondary" type="button" disabled={!ready || !question.trim()} onClick={async () => {
        if (await onAction({ action: 'ask', text: question, options: options.split('\n').filter((option) => option.trim()) })) {
          setQuestion(''); setOptions('');
        }
      }}>Задать вопрос</button>
      <h4>Слова владельца</h4>
      <Records entries={value.words} replace={setReplaces} />
      {replaces && <p>Заменяем запись «{value.words.find(({ id }) => id === replaces)?.text}»</p>}
      <Field label="Дословный текст" long value={words} set={setWords} />
      <div className="review-line">
        <button type="button" className="button secondary" disabled={!ready || !words.trim()} onClick={async () => {
          if (await onAction({ action: 'word', text: words, replaces })) {
            setWords(''); setReplaces(undefined);
          }
        }}>{replaces ? 'Сохранить замену' : 'Записать слова'}</button>
        {replaces && <button className="button quiet" type="button" onClick={() => setReplaces(undefined)}>Отменить замену</button>}
      </div>
    </div>
  </details>;
}

function Artifacts({ item }: { item: ReviewData['decisions'][number] | ReviewData['installations'][number] }) {
  return <>
    <small>{by(item)}{item.supersededAt && ` · Снято ${date(item.supersededAt)}`}</small>
    {item.buildVersion && <p>Версия {item.buildVersion}</p>}
    {item.commit && <code>Git · {item.commit}</code>}
    {item.hashes.map((hash, i) => <code key={i}>SHA-256 · {hash}</code>)}
  </>;
}

function Acceptance({ value, reviewers, figTask, ready, onAction }: Controls & {
  value: ReviewData; reviewers: string[]; figTask?: string;
}) {
  const [name, setName] = useState('');
  const [reason, setReason] = useState('');
  useDraft(Boolean(reason.trim()));
  const decision = value.decisions.find((item) => !item.supersededAt);
  const canSubmit = ready && reviewers.includes(name) && Boolean(reason.trim());
  async function submit(action: string) {
    if (await onAction({ action, author: name, reason })) setReason('');
  }
  if (figTask && !value.decisions.length) return <small>Решение по макету принимается в FigEditAI.</small>;
  return <details>
    <summary>Приёмка {decision && <span>{decision.result === 'accepted' ? 'Принято' : 'Возвращено'}</span>}</summary>
    <div className="review-list">
      {[...value.decisions].reverse().map((item) => <article className="review-box" key={item.id}>
        <strong>{item.result === 'accepted' ? 'Принято' : 'Возвращено'}</strong>
        <p>{item.reason}</p>
        <Artifacts item={item} />
      </article>)}
      {figTask ? <small>Решение по макету принимается в FigEditAI.</small>
        : !reviewers.length ? <small>Укажите, кто может принимать задачи, в настройках проекта.</small>
        : <>
          <label>Кто принимает<select value={name} onChange={(event) => setName(event.target.value)}>
            <option value="">Выберите имя</option>
            {reviewers.map((person) => <option key={person}>{person}</option>)}
          </select></label>
          <Field label="Причина решения" long value={reason} set={setReason} />
          <small>{ready ? 'Приёмка привязана к коммиту или SHA-256 файлов.' : 'Перед решением сохраните карточку.'}</small>
          <div className="review-line">
            <button type="button" className="button primary" disabled={!canSubmit} onClick={() => void submit('accept')}>Принято</button>
            <button type="button" className="button secondary" disabled={!canSubmit} onClick={() => void submit('return')}>Вернуть</button>
          </div>
        </>}
    </div>
  </details>;
}

function Release({ value, files, patch, ready, onAction }: Controls & {
  value: ReviewData; files: (Attachment & { sha256?: string })[]; patch: (fields: Partial<ReviewData>) => void;
}) {
  return <section className="review-box">
    <strong>Выпуск {value.installedAt ? `установлен ${date(value.installedAt)}` : 'не установлен'}</strong>
    <Field long label="Где стоит" value={value.where} set={(where) => patch({ where })} />
    <Field long label="Что стояло раньше" value={value.previous} set={(previous) => patch({ previous })} />
    <Field long label="Как вернуть" value={value.rollback} set={(rollback) => patch({ rollback })} />
    <Field long label="Номера задач через запятую" value={value.tasks.join(',')} set={(tasks) => patch({ tasks: tasks.split(',') })} />
    <div className="review-line">{value.tasks.map((number, index) => number.trim() && <span key={index}>{link(number)}</span>)}</div>
    {files.map((file) => <div key={file.id}>
      <a href={`/api/attachments/${file.id}?download=1`}>{file.filename}</a>
      <code>SHA-256 · {file.sha256 || 'Нет суммы'}</code>
    </div>)}
    <button className="button secondary" type="button" disabled={!ready} onClick={() => void onAction({ action: value.installed ? 'uninstall' : 'install' })}>
      {value.installed ? 'Снять отметку об установке' : 'Отметить установленным'}
    </button>
    {!ready && <small>Перед отметкой об установке сохраните карточку.</small>}
    {value.installations.length > 0 && <details>
      <summary>История установок</summary>
      {[...value.installations].reverse().map((item) => <article key={item.id} className="review-list">
        <Artifacts item={item} />
        {item.where && <p>Установка · {item.where}</p>}
        {item.previous && <p>Было · {item.previous}</p>}
        {item.rollback && <p>Возврат · {item.rollback}</p>}
        <div className="review-line">{item.tasks.map((number) => <span key={number}>{link(number)}</span>)}</div>
      </article>)}
    </details>}
  </section>;
}

export function Reviews({ task, project, value, onChange, onAction, busy, onDraftChange }: {
  task?: Task & { review?: ReviewData; figTask?: string };
  project: Board['project'] & { reviewers?: string[] };
  value: ReviewData;
  onChange: (value: ReviewData) => void;
  onAction: Run;
  onDraftChange?: (dirty: boolean) => void;
  busy: boolean;
}) {
  const drafts = useRef(new Set<string>());
  const track = useCallback((id: string, dirty: boolean) => {
    if (dirty) drafts.current.add(id);
    else drafts.current.delete(id);
    onDraftChange?.(drafts.current.size > 0);
  }, [onDraftChange]);
  const [platform, setPlatform] = useState<keyof typeof platforms>('server');
  const ready = Boolean(task && !busy && JSON.stringify(task.review) === JSON.stringify(value));
  const patch = (fields: Partial<ReviewData>) => onChange({ ...value, ...fields });
  const total = value.checks.length;
  const passed = value.checks.filter((item) => item.result === 'passed').length;
  return <fieldset disabled={busy} className="task-review">
    <details>
      <summary>Тип, связи и версия <span>{kinds[value.kind]} · {stages[value.stage]}</span></summary>
      <div className="review-list">
        <div className="review-pair">
          <Choice label="Тип" value={value.kind} options={kinds} set={(kind) => patch({ kind })} />
          <Choice label="Платформа" value={value.platform} options={platforms} set={(platform) => patch({ platform })} />
          <Choice label="Этап" value={value.stage} options={stages} set={(stage) => patch({ stage })} />
          <Field label="Версия" value={value.buildVersion} set={(buildVersion) => patch({ buildVersion })} />
        </div>
        <Field label="Коммит" value={value.commit} placeholder="Полный идентификатор коммита" set={(commit) => patch({ commit })} />
        <div className="review-pair">
          {(['parent', 'derivedFrom', 'duplicateOf'] as const).map((key) => <div className="review-list" key={key}>
            <Field label={{ parent: 'Общая функция', derivedFrom: 'Вынесено из', duplicateOf: 'Повтор' }[key]}
              value={value[key]} placeholder="Номер задачи" set={(text) => patch({ [key]: text })} />
            {value[key] && task?.review?.[key] === value[key] && link(value[key])}
          </div>)}
        </div>
        {(value.kind === 'feature' || value.children.length > 0) && <section className="review-box">
          <strong>Дочерние задачи</strong>
          {value.children.map((item) => <div className="review-list" key={item.number}>
            <p>{link(item.number)} {item.title}</p>
            <small>{[platforms[item.platform], stages[item.stage], item.buildVersion, item.commit].filter(Boolean).join(' · ')}</small>
          </div>)}
          {value.kind === 'feature' && <>
            <Choice label="Новая задача" value={platform} options={platforms} set={setPlatform} />
            <button type="button" className="button secondary" disabled={!ready || !platform}
              onClick={() => void onAction({ action: 'child', platform })}><Plus size={15} /> Создать в планировании</button>
            {!ready && <small>Сначала сохраните функцию.</small>}
          </>}
        </section>}
        {value.kind === 'release' && <Release value={value} files={task?.attachments ?? []} patch={patch} ready={ready} onAction={onAction} />}
      </div>
    </details>
    <details>
      <summary>Готово, когда <span>{total ? `Прошло ${passed} из ${total}` : 'Добавьте критерии'}</span></summary>
      <div className="review-list">
        {value.checks.map((check) => <CheckEditor key={check.id} check={check} task={task} ready={ready} onAction={onAction}
          change={(fields) => patch({ checks: value.checks.map((item) => item.id === check.id ? { ...item, ...fields } : item) })}
          remove={() => {
            if (window.confirm('Убрать пункт из списка при сохранении карточки?')) {
              patch({ checks: value.checks.filter((item) => item.id !== check.id) });
            }
          }} />)}
        <button className="button secondary" type="button" onClick={() => patch({
          checks: [...value.checks, { ...emptyCheck, id: crypto.randomUUID(), buildVersion: value.buildVersion }],
        })}><Plus size={15} /> Добавить критерий</button>
      </div>
    </details>
    <Drafts.Provider value={track}>
      <Acceptance value={value} ready={ready} onAction={onAction} figTask={task?.figTask} reviewers={project.reviewers ?? []} />
      <Owner value={value} ready={ready} onAction={onAction} />
    </Drafts.Provider>
  </fieldset>;
}
