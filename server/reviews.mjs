import { matchesOriginal } from './files.mjs';
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { emptyCheck, emptyReview, kinds, platforms, results, stages } from '../shared/reviews.ts';

const text = z.string().max(8000);
const requiredText = text.refine((value) => Boolean(value.trim()));
const short = z.string().trim().max(160);
const snapshotFields = ['screenshot', 'before', 'after'];
const checkFields = z.object({
  id: z.uuid(), text, result: z.enum(Object.keys(results)), reason: text, data: text,
  buildVersion: short, tester: short, screenshot: short, before: short, after: short,
  steps: text, expected: text, actual: text,
}).partial();
// Only editable fields are accepted from a task PATCH. In particular, a stale or
// forged copy of owner answers, install history or approvals cannot replace them.
const reviewFields = z.object({
  kind: z.enum(Object.keys(kinds)), platform: z.enum(Object.keys(platforms)), stage: z.enum(Object.keys(stages)),
  buildVersion: short, commit: short, parent: short, derivedFrom: short, duplicateOf: short,
  checks: z.array(checkFields).max(200), where: text, previous: text, rollback: text,
  tasks: z.array(short).max(2000),
}).partial();

const answer = z.object({ questionId: z.uuid(), text: requiredText });
const actions = {
  ask: z.object({ text: requiredText, options: z.array(requiredText).max(20).default([]) }),
  answer,
  chatAnswer: answer.extend({ version: z.int().positive() }),
  word: z.object({ text: requiredText, replaces: z.uuid().optional() }),
  accept: z.object({ reason: requiredText }),
  return: z.object({ reason: requiredText }),
  install: z.object({}),
  uninstall: z.object({}),
  bug: z.object({ checkId: z.uuid() }),
  child: z.object({ platform: z.enum(Object.keys(platforms).filter(Boolean)) }),
};

function supersede(records, date) {
  for (const item of records) if (!item.supersededAt) item.supersededAt = date;
}

function invalidate(data, date) {
  supersede(data.decisions, date);
  supersede(data.installations, date);
  data.installedAt = null;
  data.installed = false;
}

export function createReviews({ db, run, get, all, transaction, RequestError, task, project, column,
  attachments, taskDetails, resolveTask, insertTask, touchTask, checkVersion, fileDirectory }) {
  function migrate() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_reviews (
        taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        data TEXT NOT NULL,
        pending INTEGER NOT NULL,
        installed INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_reviews_parent ON task_reviews(json_extract(data, '$.parent'));
    `);
  }

  function parse(schema, value) {
    const result = schema.safeParse(value);
    if (!result.success) {
      const field = result.error.issues[0].path.join('.');
      throw new RequestError(400, field ? `Проверьте поле «${field}».` : 'Проверьте данные карточки.');
    }
    return result.data;
  }

  function load(id) {
    const row = get('SELECT data FROM task_reviews WHERE taskId = ?', id);
    return row ? JSON.parse(row.data) : structuredClone(emptyReview);
  }

  function hasOpenQuestions(data) {
    return data.questions.some((question) => !question.answers.length);
  }

  function save(id, data) {
    const pending = hasOpenQuestions(data);
    run(`INSERT INTO task_reviews (taskId, data, pending, installed) VALUES (?, ?, ?, ?)
      ON CONFLICT(taskId) DO UPDATE SET data = excluded.data, pending = excluded.pending, installed = excluded.installed`,
    id, JSON.stringify(data), Number(pending), Number(data.installed));
  }

  function read(id) {
    const data = load(id);
    const current = task(id);
    data.children = all(`
      SELECT t.number, t.title, json_extract(r.data, '$.platform') AS platform,
        json_extract(r.data, '$.stage') AS stage, json_extract(r.data, '$.commit') AS "commit",
        json_extract(r.data, '$.buildVersion') AS buildVersion
      FROM task_reviews r JOIN tasks t ON t.id = r.taskId JOIN columns c ON c.id = t.columnId
      WHERE json_extract(r.data, '$.parent') = ? AND c.projectId = ?
      ORDER BY c.position, t.position`, current.number, column(current.columnId).projectId);
    return data;
  }

  function filesChanged(id) {
    const data = load(id);
    if (!data.installed && !data.decisions.some((entry) => !entry.supersededAt)) return;
    invalidate(data, Date.now());
    save(id, data);
  }

  function verify(id) {
    const snapshot = load(id);
    const active = [...snapshot.installations, ...snapshot.decisions].filter((item) => !item.supersededAt);
    if (!active.length) return;
    const files = attachments(id);
    const hashes = JSON.stringify(files.map((f) => f.sha256).filter(Boolean));
    if (active.every((item) => JSON.stringify(item.hashes) === hashes)
      && files.every((file) => matchesOriginal(fileDirectory,file))) return;
    transaction(() => {
      // A concurrent editor may have already replaced the decision.
      if (JSON.stringify(load(id)) !== JSON.stringify(snapshot)) return;
      filesChanged(id);
      touchTask(id,'AI Task Manager','Снята отметка — оригинал изменён или недоступен');
    });
  }

  function checkList(id, items, previous, author) {
    const images = new Set(attachments(id).filter((file) => file.mime.startsWith('image/')).map((file) => file.id));
    const seen = new Set();
    return items.map((item) => {
      const prior = previous.find((check) => check.id === item.id);
      const check = { ...emptyCheck, ...prior, ...item, id: item.id ?? randomUUID() };
      if (seen.has(check.id)) throw new RequestError(400, 'Пункт проверки повторяется.');
      seen.add(check.id);
      if (snapshotFields.some((key) => check[key] && !images.has(check[key]))) {
        throw new RequestError(400, 'Выберите снимок из материалов этой задачи.');
      }
      if ((!prior || JSON.stringify(prior) !== JSON.stringify(check)) && (check.result !== 'untested' || check.reason.trim())) {
        check.checkedAt = Date.now();
        if (!check.tester && author) check.tester = author;
      } else if (check.result === 'untested' && !check.reason.trim()) {
        check.checkedAt = null;
      }
      return check;
    });
  }

  function update(id, body, author) {
    const current = task(id);
    const projectId = column(current.columnId).projectId;
    const patch = parse(reviewFields, body);
    const data = load(id);
    function ref(value) {
      const linked = task(resolveTask(value, projectId));
      if (linked.id === id) throw new RequestError(400, 'Нельзя связать карточку с самой собой.');
      return linked.number;
    }
    for (const key of ['parent', 'derivedFrom', 'duplicateOf']) {
      if (patch[key]) patch[key] = ref(patch[key]);
    }
    if (patch.parent && patch.parent !== data.parent) {
      const seen = new Set([current.number]);
      let parent = patch.parent;
      while (parent) {
        if (seen.has(parent)) throw new RequestError(400, 'В цепочке родительских задач есть цикл.');
        seen.add(parent);
        parent = load(resolveTask(parent, projectId)).parent;
      }
    }
    if (patch.tasks) patch.tasks = [...new Set(patch.tasks.filter(Boolean).map(ref))];
    if (patch.checks) patch.checks = checkList(id, patch.checks, data.checks, author);
    const next = { ...data, ...patch };
    if (next.commit !== data.commit || next.kind !== data.kind || next.buildVersion !== data.buildVersion) {
      invalidate(next, Date.now());
    }
    if (JSON.stringify(data) === JSON.stringify(next)) return false;
    save(id, next);
    return true;
  }

  function bugTask(current, projectId, check, author, copied) {
    if (check?.result !== 'failed') throw new RequestError(400, 'Выберите пункт, который не прошёл проверку.');
    if (check.bug) throw new RequestError(409, 'Для этого пункта уже есть ошибка.');
    const planning = get('SELECT id FROM columns WHERE projectId = ? AND isPlanning = 1', projectId);
    if (!planning) throw new RequestError(409, 'Не найдена колонка планирования.');
    const data = load(current.id);
    const buildVersion = check.buildVersion || data.buildVersion;
    const files = attachments(current.id).filter((file) => snapshotFields.some((key) => file.id === check[key]));
    const copies = files.map(({ filename, storedName, mime, size, sha256, private: restricted, caption }) => {
      const name = randomUUID();
      const path = join(fileDirectory, name);
      copyFileSync(join(fileDirectory, storedName), path, constants.COPYFILE_EXCL);
      copied.push(path);
      return { filename, storedName: name, mime, size, sha256, private: Boolean(restricted), caption };
    });
    const bug = insertTask(planning.id, {
      title: `Ошибка · ${check.text.trim() || current.title}`.slice(0, 180),
      description: [
        `Проверка ${current.number}\n${check.text}`, `Шаги\n${check.steps}`, `Данные\n${check.data}`,
        `Ожидалось\n${check.expected || check.text}`, `Получилось\n${check.actual || check.reason}`,
        `Версия\n${buildVersion}`,
      ].join('\n\n'),
      author: author ?? undefined, review: { kind: 'bug', derivedFrom: current.number, buildVersion, platform: data.platform },
    }, copies);
    check.bug = bug.number;
    return `Создана ошибка ${bug.number}`;
  }

  function perform(id, body, viaMcp, copied) {
    const current = task(id);
    if (current.archivedAt != null) throw new RequestError(409, 'Сначала восстановите задачу из архива.');
    const projectId = column(current.columnId).projectId;
    const action = body?.action;
    if (viaMcp && !['ask','chatAnswer','accept','return','install'].includes(action)) throw new RequestError(403, 'Действие недоступно через MCP.');
    if (typeof action !== 'string' || !Object.hasOwn(actions, action)) throw new RequestError(400, 'Выберите действие.');
    checkVersion(id, body.version);
    const fields = parse(actions[action], body);
    if ((action === 'accept' || action === 'install') && !attachments(id).every((f) => matchesOriginal(fileDirectory,f))) {
      throw new RequestError(409,'Проверьте оригиналы вложений. Файл изменился или недоступен.');
    }
    const author = parse(z.string().trim().max(100).nullish(), body.author) || null;
    const data = load(id);
    const now = Date.now();
    const entry = { id: randomUUID(), author, createdAt: now };
    const snapshot = () => ({
      ...entry, supersededAt: null, commit: data.commit, buildVersion: data.buildVersion,
      hashes: attachments(id).map((file) => file.sha256).filter(Boolean),
    });
    let event;
    switch (action) {
      case 'ask':
        data.questions.push({ ...entry, ...fields, answers: [] });
        event = 'Задан вопрос владельцу';
        break;
      case 'chatAnswer':
      case 'answer': {
        const question = data.questions.find((item) => item.id === fields.questionId);
        if (!question) throw new RequestError(404, 'Вопрос не найден.');
        const fromChat = action === 'chatAnswer';
        if (fromChat && viaMcp && !author) throw new RequestError(400, 'Укажите имя сессии.');
        if (fromChat && question.answers.length) throw new RequestError(409, 'На этот вопрос уже ответили.');
        const wasOpen = !question.answers.length;
        supersede(question.answers, now);
        question.answers.push({ ...entry, text: fields.text, supersededAt: null, ...(fromChat ? {source:'chat'} : {}) });
        if (wasOpen && !hasOpenQuestions(data) && JSON.parse(current.wait)?.type === 'owner') {
          run("UPDATE tasks SET state='free', wait=NULL, stateSince=? WHERE id=?",now,id);
        }
        event = fromChat ? 'Записан ответ владельца из чата' : 'Сохранён ответ на вопрос';
        break;
      }
      case 'word':
        if (fields.replaces) {
          const prior = data.words.find((item) => item.id === fields.replaces);
          if (!prior || prior.supersededAt) throw new RequestError(409, 'Эти слова уже заменены или недоступны.');
          prior.supersededAt = now;
        }
        data.words.push({ ...entry, text: fields.text, supersededAt: null });
        event = 'Записаны слова владельца';
        break;
      case 'accept':
      case 'return': {
        if (current.figTask) throw new RequestError(409, 'Решение по макету принимается в FigEditAI.');
        if (!author || !project(projectId).reviewers.includes(author)) {
          throw new RequestError(403, 'Право приёмки задаётся в настройках проекта.');
        }
        const target = snapshot();
        if (action === 'accept' && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(target.commit) &&
          !target.hashes.some((hash) => /^[0-9a-f]{64}$/i.test(hash))) {
          throw new RequestError(400, 'Для приёмки укажите полный идентификатор коммита Git или приложите файл с SHA-256.');
        }
        supersede(data.decisions, now);
        data.decisions.push({ ...target, result: action === 'accept' ? 'accepted' : 'returned', reason: fields.reason });
        event = action === 'accept' ? 'Задача принята' : 'Задача возвращена';
        break;
      }
      case 'install':
      case 'uninstall':
        if (data.kind !== 'release') throw new RequestError(400, 'Действие доступно только для выпуска.');
        if (data.installed === (action === 'install')) throw new RequestError(409, 'Состояние установки уже изменилось.');
        supersede(data.installations, now);
        data.installed = action === 'install';
        data.installedAt = data.installed ? now : null;
        if (data.installed) data.installations.push({
          ...snapshot(), where: data.where, previous: data.previous, rollback: data.rollback, tasks: data.tasks,
        });
        event = data.installed ? 'Выпуск установлен' : 'Установка отменена';
        break;
      case 'child': {
        if (data.kind !== 'feature') throw new RequestError(400, 'Выберите карточку функции.');
        const planning = get('SELECT id FROM columns WHERE projectId = ? AND isPlanning = 1', projectId);
        if (!planning) throw new RequestError(409, 'Не найдена колонка планирования.');
        const child = insertTask(planning.id, {
          title: `${platforms[fields.platform]} · ${current.title}`.slice(0, 180),
          author: author ?? undefined, review: { parent: current.number, platform: fields.platform },
        });
        event = `Создана дочерняя задача ${child.number}`;
        break;
      }
      case 'bug':
        event = bugTask(current, projectId, data.checks.find((item) => item.id === fields.checkId), author, copied);
        break;
    }
    save(id, data);
    touchTask(id, author, event);
    return taskDetails(id);
  }

  function action(id, body, viaMcp = false) {
    const copied = [];
    try {
      return transaction(() => perform(id, body, viaMcp, copied));
    } catch (error) {
      for (const path of copied) rmSync(path, { force: true });
      throw error;
    }
  }

  return {
    migrate, read, update, action, filesChanged, verify,
    usesFile: (id, fileId) => load(id).checks.some((check) => snapshotFields.some((key) => check[key] === fileId)),
    ownerPending: (id) => Boolean(get('SELECT pending FROM task_reviews WHERE taskId = ?', id)?.pending),
  };
}
