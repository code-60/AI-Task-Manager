import { useId } from 'react';
import { priorityLabels, stateLabels, type Column, type Task, type Work } from './api';
import './task-work.css';

export function workOf(task?: Task): Work {
  const { priority = 'normal', notBefore = null, figTask = '', assignee = '', state = 'free', now = '', next = '', wait = null } = task ?? {};
  return { assignee, state, now, next, wait, priority, notBefore, figTask };
}

const waitLabels = { task: 'Карточку', release: 'Выпуск', date: 'Дату', owner: 'Владельца', person: 'Человека' };
const dateTime = new Intl.DateTimeFormat('ru-RU', {dateStyle:'medium', timeStyle:'short'});

export function WorkFields({work, onChange, columns, busy}: {
  work: Work; onChange: (work:Work) => void; columns: Column[]; busy:boolean;
}) {
  const list = useId();
  const cards = columns.flatMap((c) => c.tasks);
  const wait = work.wait;
  return (
    <fieldset className="work-fields" disabled={busy}>
      <label>Ведущая сессия
        <input list={list} maxLength={100} placeholder="Не назначен" value={work.assignee}
          onChange={(e) => onChange({...work, assignee:e.target.value})} />
        <datalist id={list}>{[...new Set(cards.map((c) => c.assignee).filter(Boolean))].map((s) => <option key={s}>{s}</option>)}</datalist>
      </label>
      <label>Состояние
        <select value={work.state} onChange={(e) => onChange({...work, state:e.target.value as Work['state'],
          wait:e.target.value === 'waiting' ? wait : null})}>
          {Object.entries(stateLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>
      {work.state === 'waiting' && <>
        <label>Чего ждём
          <select value={wait?.type ?? ''} onChange={(e) => onChange({...work,
            wait:e.target.value ? {type:e.target.value as keyof typeof waitLabels, target:'', asked:false} : null})}>
            <option value="">Уточнить позже</option>
            {Object.entries(waitLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        {wait && wait.type !== 'owner' && <label>{wait.type === 'date' ? 'До какого дня' : wait.type === 'person' ? 'Имя' : 'Номер или ID'}
          <input type={wait.type === 'date' ? 'date' : 'text'} value={wait.target} maxLength={200}
            onChange={(e) => onChange({...work,wait:{...wait,target:e.target.value}})} />
        </label>}
        {wait && (wait.type === 'person' || wait.type === 'owner') && <label className="work-check">
          <input type="checkbox" checked={wait.asked} onChange={(e) => onChange({...work,wait:{...wait,asked:e.target.checked}})} />
          Уже спросили
        </label>}
      </>}
      <label>Что сейчас<input maxLength={500} value={work.now} onChange={(e) => onChange({...work, now:e.target.value})} /></label>
      <label>Что дальше<input maxLength={500} value={work.next} onChange={(e) => onChange({...work, next:e.target.value})} /></label>
      <label>Срочность<select value={work.priority} onChange={(e) => onChange({...work,priority:e.target.value as Work['priority']})}>
        {Object.entries(priorityLabels).map(([key,label]) => <option value={key} key={key}>{label}</option>)}
      </select></label>
      <label>Не раньше даты<input type="date" value={work.notBefore ?? ''} onChange={(e) => onChange({...work,notBefore:e.target.value || null})} /></label>
      <label>Задача FigEditAI<input placeholder="t-…" value={work.figTask} maxLength={100} onChange={(e) => onChange({...work,figTask:e.target.value})} /></label>
      {work.figTask && <p className="work-hint">Решение по макету принимается в FigEditAI.</p>}
    </fieldset>
  );
}

export function Activity({task, busy, text, setText, add, mark, restore}: {
  task:Task; busy:boolean; text:string; setText:(v:string)=>void; add:()=>void;
  mark:(id:string, obsolete:boolean)=>void; restore:(text:string)=>void;
}) {
  return <>
    <div className="work-log">
      <label>Новая запись<textarea rows={3} disabled={busy} maxLength={24000} value={text}
        placeholder="Что изменилось?" onChange={(e) => setText(e.target.value)} /></label>
      <button className="button secondary" type="button" disabled={busy || !text.trim()} onClick={add}>Добавить в ленту</button>
      {task.entries.map((entry) => <article key={entry.id} className={entry.obsolete ? 'work-old' : ''}>
        <small>{entry.author || 'Автор не указан'} · {dateTime.format(entry.createdAt)} {entry.obsolete ? ' · Устарела' : ''}</small>
        <p>{entry.text}</p>
        <button type="button" className="work-link" disabled={busy} onClick={() => mark(entry.id,!entry.obsolete)}>
          {entry.obsolete ? 'Снова актуальна' : 'Пометить устаревшей'}
        </button>
      </article>)}
    </div>
    <details className="work-log">
      <summary>История изменений · {task.history.length}</summary>
      {task.history.map((item) => <article key={item.id}>
        <small>{item.author || 'Автор не указан'} · {dateTime.format(item.createdAt)}</small>
        <p>{item.action}</p>
        {item.previousDescription !== null && <details>
          <summary>Прежнее описание</summary>
          <p>{item.previousDescription || 'Пустое описание'}</p>
          <button type="button" className="work-link" disabled={busy} onClick={() => restore(item.previousDescription!)}>
            Вернуть в черновик
          </button>
        </details>}
      </article>)}
    </details>
  </>;
}
