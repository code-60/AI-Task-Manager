import { startBackups, backupStatus } from './backup.mjs';
import { allowedPathSegments, hashUpload } from './files.mjs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import express from 'express';
import multer from 'multer';
import { getSchema } from '@tiptap/core';
import { NoteAttachment, NoteText } from '../shared/note-schema.ts';
import { automaticAgent, chooseCodeDirectory, createAgentWorker, projectCodeDirectory } from './agent-runner.mjs';
import { sendZip, taskBundle } from './export.mjs';
import { openStore, projectColors, RequestError } from './store.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataPath = resolve(process.env.AI_TASK_DATA_DIR || join(root, '.data'));
const fileDirectory = join(dataPath, 'attachments');
const serverPort = Number(process.env.AI_TASK_PORT ?? 4317);
const noteSchema = getSchema([NoteText, NoteAttachment]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const allowedMedia = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif',
  'image/heic', 'image/heif', 'image/tiff', 'image/bmp',
  'video/mp4', 'video/webm', 'video/quicktime', 'video/mpeg', 'video/x-m4v',
  'video/ogg', 'video/x-matroska', 'video/x-msvideo',
  'audio/mpeg', 'audio/mp4', 'audio/webm', 'audio/ogg', 'audio/opus',
  'audio/aac', 'audio/flac', 'audio/wav', 'audio/x-wav', 'audio/wave',
  'audio/vnd.wave', 'audio/x-m4a', 'audio/aiff', 'audio/x-aiff',
]);

mkdirSync(fileDirectory, { recursive: true, mode: 0o700 });
const store = openStore(join(dataPath, 'tasks.sqlite'));
const agentWorker = createAgentWorker(store, dataPath, fileDirectory);
const app = express();
const server = createServer(app);
const api = express.Router();
const exec = promisify(execFile);
app.disable('x-powered-by');

function removeQueuedFiles() {
  for (const { storedName } of store.pendingFileDeletions()) {
    try {
      rmSync(join(fileDirectory, storedName), { force: true });
      store.completeFileDeletion(storedName);
    } catch (error) {
      console.error('Не удалось удалить файл вложения. Повторим при следующем запуске.', error);
    }
  }
}

removeQueuedFiles();

app.use((request, response, next) => {
  const { port } = server.address();
  const localHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!localHosts.includes(request.get('host'))) {
    return next(new RequestError(403, 'Приложение доступно на этом Mac.'));
  }

  const origin = request.get('origin');
  if (origin && !localHosts.some((host) => origin === `http://${host}`)) {
    return next(new RequestError(403, 'Запрос с другого сайта отклонён.'));
  }
  next();
});
app.use('/api', api);
api.use(express.json({ limit: '1mb' }));
api.use((_request, response, next) => {
  response.set('Cache-Control', 'no-store');
  next();
});

function readText(value, label, length, required = false) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text && required) throw new RequestError(400, `Заполните поле «${label}».`);
  if (text.length > length) throw new RequestError(400, `Поле «${label}» вмещает до ${length} символов.`);
  return text;
}

async function projectDesignFile(value) {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string' || !isAbsolute(value) || extname(value).toLowerCase() !== '.fig') {
    throw new RequestError(400, 'Укажите полный путь к файлу FigEditAI (.fig).');
  }
  try {
    const path = await realpath(value);
    if (extname(path).toLowerCase() === '.fig' && (await stat(path)).isFile()) return path;
  } catch {
    // The file may have been moved or become unavailable since it was selected.
  }
  throw new RequestError(400, 'Макет недоступен. Выберите файл .fig заново в настройках проекта.');
}

async function attachmentDirectories(value) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !isAbsolute(entry))) {
    throw new RequestError(400, 'Укажите полные пути к папкам с материалами.');
  }
  const folders = new Set();
  for (const entry of value) {
    const folder = await projectCodeDirectory(entry, dataPath).catch(() => null);
    if (!folder || !allowedPathSegments(folder)) {
      throw new RequestError(400, 'Проверьте папку с материалами «' + entry + '». Выберите доступную папку без скрытых каталогов.');
    }
    folders.add(folder);
  }
  return [...folders];
}

async function projectFields(body) {
  const name = readText(body?.name, 'Название проекта', 100, true);
  const description = readText(body?.description, 'Описание проекта', 500);
  const color = body?.color ?? 'clay';
  if (!projectColors.includes(color)) throw new RequestError(400, 'Выберите цвет проекта.');
  const agent = automaticAgent(body?.agent);
  const path = body?.codeDirectory === undefined ? body?.agent?.codeDirectory : body.codeDirectory;
  const designFile = await projectDesignFile(body?.designFile);
  return { name, description, color, designFile, agent, reviewers:body?.reviewers,
    attachmentDirectories: await attachmentDirectories(body?.attachmentDirectories),
    heavyLock:body?.heavyLock, pausedUntil:body?.pausedUntil,autoArchiveDays:body?.autoArchiveDays,codeDirectory: await projectCodeDirectory(path, dataPath) };
}

api.get('/backups', (_request,response) => response.json(backupStatus()));
api.get('/projects/:id/planning',(request,response) => response.json(store.planning.read(request.params.id)));
api.post('/projects/:id/planning',(request,response) => response.json(store.planning.act(request.params.id,request.body)));
api.get('/projects', (_request, response) => response.json(store.projects()));
api.post('/projects', async (request, response) => {
  response.status(201).json(store.createProject(await projectFields(request.body)));
});
api.get('/projects/:id', (request, response) => response.json(store.board(request.params.id, request.query)));
api.get('/projects/:id/revision', (_request, response) => response.json({revision: store.revision()}));
api.get('/projects/:id/search', (request, response) => response.json(store.search(request.params.id, request.query)));
api.get('/projects/:id/archive', (request, response) => response.json(store.archivedTasks(request.params.id)));
api.patch('/projects/:id', async (request, response) => {
  const {name,color,description} = store.project(request.params.id);
  const fields = await projectFields({name,color,description,...request.body});
  response.json(store.editProject(request.params.id,fields));
  if (request.body?.autoArchiveDays) archiveDue();
});
api.delete('/projects/:id', (request, response) => {
  store.removeProject(request.params.id);
  agentWorker.removeProject(request.params.id);
  removeQueuedFiles();
  response.status(204).end();
});
api.post('/project-agent/folder', async (request, response) => {
  response.json({ codeDirectory: await chooseCodeDirectory(request.body?.purpose === 'attachments') });
});
api.post('/project-design/file', async (_request, response) => {
  try {
    const { stdout } = await exec('/usr/bin/osascript', [
      '-e', 'POSIX path of (choose file with prompt "Выберите макет FigEditAI" of type {"fig"})',
    ], { timeout: 120_000 });
    response.json({ designFile: stdout.trim() });
  } catch (error) {
    if (String(error.stderr).includes('(-128)')) return response.json({ designFile: null });
    throw new RequestError(503, 'Окно выбора файла недоступно. Вставьте полный путь из Finder.');
  }
});
api.post('/projects/:id/design/open', async (request, response) => {
  const file = await projectDesignFile(store.project(request.params.id).designFile);
  if (!file) throw new RequestError(400, 'Выберите макет FigEditAI в настройках проекта.');
  try {
    const app = [resolve(root,'../FigEditAI/target/FigEditAI.app'),
      '/Applications/FigEditAI.app',join(homedir(),'Applications/FigEditAI.app')].find(existsSync);
    await exec('/usr/bin/open', ['-a', app ?? 'FigEditAI',file], {timeout:15_000});
    response.status(204).end();
  } catch {
    throw new RequestError(503, 'Не удалось открыть макет. Проверьте, что FigEditAI установлен на этом Mac.');
  }
});

api.post('/projects/:id/columns', (request, response) => {
  const name = readText(request.body?.name, 'Название колонки', 60, true);
  response.status(201).json(store.createColumn(request.params.id, name));
});
api.patch('/columns/:id', (request, response) => {
  const name = readText(request.body?.name, 'Название колонки', 60, true);
  response.json(store.editColumn(request.params.id, name));
});
api.param('id', (request, _response, next, ref) => {
  if (request.path.startsWith('/tasks/')) request.params.id = store.resolveTask(ref);
  next();
});
api.post('/tasks/:id/review', (request, response) => {
  response.json(store.reviewAction(request.params.id,request.body));
});
api.post('/tasks/:id/entries', (request, response) => {
  response.status(201).json(store.addEntry(request.params.id, request.body));
});
api.patch('/tasks/:id/entries/:entryId', (request, response) => {
  response.json(store.markEntry(request.params.id, request.params.entryId, request.body));
});
api.get('/tasks/:id', (request, response) => response.json(store.taskDetails(request.params.id)));
api.post('/tasks/:id/agent/stop', (request, response) => {
  agentWorker.cancel(store.stopAgentRun(request.params.id));
  response.json(store.taskDetails(request.params.id));
});
api.patch('/tasks/:id/archive', (request, response) => {
  const archived = request.body?.archived;
  if (typeof archived !== 'boolean') throw new RequestError(400, 'Укажите состояние архива.');
  store.setTaskArchived(request.params.id, archived, request.body);
  if (archived) agentWorker.cancel(store.stopAgentRun(request.params.id));
  response.status(204).end();
});
api.patch('/tasks/:id/position', (request, response) => {
  const columnId = readText(request.body?.columnId, 'Колонка', 36, true);
  const beforeId = readText(request.body?.beforeId, 'Следующая задача', 36) || null;
  response.json(store.moveTask(request.params.id, columnId, beforeId, request.body));
});

const uploadOptions = {
  storage: multer.diskStorage({
    destination: fileDirectory,
    filename: (_request, _file, callback) => callback(null, randomUUID()),
  }),
  defParamCharset: 'utf8',
  limits: { files: 20, fileSize: 500 * 1024 * 1024, fields: 0 },
};

const uploadFiles = multer(uploadOptions).array('files', 20);
const uploadTask = multer({
  ...uploadOptions,
  limits: { ...uploadOptions.limits, fields: 1, fieldSize: 1024 * 1024 },
}).array('files', 20);
const uploadNote = multer({
  ...uploadOptions,
  limits: { ...uploadOptions.limits, fields: 1, fieldSize: 1024 * 1024 },
}).array('files', 20);

function formDetails(request, message) {
  if (!request.is('multipart/form-data')) return request.body;
  try {
    return JSON.parse(request.body?.details);
  } catch {
    throw new RequestError(400, message);
  }
}

function taskFields(request) {
  return formDetails(request, 'Данные задачи повреждены.');
}

async function hashTaskFiles(request, _response, next) {
  try {
    for (const file of request.files ?? []) file.sha256 = await hashUpload(file.path);
    next();
  } catch (error) {
    for (const file of request.files ?? []) rmSync(file.path,{force:true});
    throw error;
  }
}

function withUploadedFiles(request, operation) {
  const files = request.files ?? [];
  try {
    return operation(files.map((file) => ({
      filename: readText(file.originalname, 'Имя файла', 255, true),
      storedName: file.filename,
      mime: file.mimetype,
      size: file.size,
      sha256: file.sha256,
    })));
  } catch (error) {
    for (const file of files) rmSync(file.path, { force: true });
    throw error;
  }
}

api.post('/columns/:id/tasks', uploadTask, hashTaskFiles, (request, response) => {
  const created = withUploadedFiles(request, (files) => store.createTask(request.params.id, taskFields(request), files));
  response.status(201).json(created);
});
api.patch('/tasks/:id', uploadTask, hashTaskFiles, (request, response) => {
  const updated = withUploadedFiles(request, (files) => store.editTask(request.params.id, taskFields(request), files));
  response.json(updated);
});

api.post('/tasks/:id/attachments', (request, _response, next) => {
  store.taskDetails(request.params.id);
  next();
}, uploadFiles, hashTaskFiles, (request, response) => {
  if (!request.files?.length) throw new RequestError(400, 'Добавьте хотя бы один файл.');
  const updated = withUploadedFiles(request, (files) => store.addAttachments(request.params.id, files));
  response.status(201).json(updated);
});
function sendAttachment(response, file, download) {
  const inline = allowedMedia.has(file.mime);
  const mime = inline ? file.mime : 'application/octet-stream';
  if (download || !inline) response.attachment(file.filename);
  response.set({
    'Content-Type': mime,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  response.sendFile(file.storedName, { root: fileDirectory });
}

api.get('/attachments/:id', (request, response) => {
  sendAttachment(response, store.attachment(request.params.id), request.query.download === '1');
});
api.get('/attachments/:id/thumbnail', async (request, response) => {
  const file = store.attachment(request.params.id);
  if (!allowedMedia.has(file.mime) || !file.mime.startsWith('image/')) {
    throw new RequestError(404, 'Предпросмотр недоступен.');
  }
  if (process.platform !== 'darwin') return sendAttachment(response, file, false);

  const directory = await mkdtemp(join(tmpdir(), 'ai-task-photo-'));
  const thumbnail = join(directory, 'photo.jpg');
  try {
    await exec('/usr/bin/sips', ['-s', 'format', 'jpeg', '-Z', '320', join(fileDirectory, file.storedName), '--out', thumbnail], { timeout: 5000 });
    response.type('image/jpeg').set('X-Content-Type-Options', 'nosniff').send(await readFile(thumbnail));
  } catch {
    sendAttachment(response, file, false);
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(console.error);
  }
});
api.patch('/attachments/:id', (request, response) => {
  response.json(store.editAttachment(request.params.id, request.body));
});
api.delete('/attachments/:id', (request, response) => {
  store.removeAttachment(request.params.id,request.body);
  removeQueuedFiles();
  response.status(204).end();
});

function checkedNoteContent(value) {
  try {
    if (value?.type !== 'doc') throw new Error('Expected document');
    const document = noteSchema.nodeFromJSON(value);
    document.check();
    const referencedFiles = new Set();
    document.descendants((node) => {
      if (node.type.name !== NoteAttachment.name) return;
      if (typeof node.attrs.id !== 'string' || !uuid.test(node.attrs.id)) throw new Error('Invalid attachment');
      referencedFiles.add(node.attrs.id);
    });
    return {
      content: JSON.stringify(document.toJSON()),
      excerpt: document.textBetween(0, document.content.size, ' ').replace(/\s+/g, ' ').trim().slice(0, 200),
      referencedFiles,
    };
  } catch {
    throw new RequestError(400, 'Проверьте содержимое заметки и вложения.');
  }
}

function saveNote(request, response, creating) {
  const saved = withUploadedFiles(request, (files) => {
    const body = formDetails(request, 'Данные заметки повреждены.');
    const id = creating ? body?.id : request.params.noteId;
    if (typeof id !== 'string' || !uuid.test(id)) throw new RequestError(400, 'Некорректный идентификатор заметки.');
    const title = readText(body?.title, 'Название заметки', 160, true);
    const fields = checkedNoteContent(body?.content);
    const ids = body?.attachmentIds ?? [];
    if (!Array.isArray(ids) || ids.length !== files.length || new Set(ids).size !== ids.length ||
        ids.some((id) => typeof id !== 'string' || !uuid.test(id))) {
      throw new RequestError(400, 'Проверьте список прикреплённых файлов.');
    }
    return store.saveNote(request.params.id, id, { title, ...fields },
      files.map((file, index) => ({ ...file, id: ids[index] })), creating);
  });
  removeQueuedFiles();
  response.status(creating ? 201 : 200).json(saved);
}

api.get('/projects/:id/notes', (request, response) => response.json(store.notes(request.params.id)));
api.post('/projects/:id/notes', uploadNote, (request, response) => saveNote(request, response, true));
api.get('/projects/:id/notes/:noteId', (request, response) => {
  response.json(store.noteDetails(request.params.id, request.params.noteId));
});
api.patch('/projects/:id/notes/:noteId', uploadNote, (request, response) => saveNote(request, response, false));
api.delete('/projects/:id/notes/:noteId', (request, response) => {
  store.removeNote(request.params.id, request.params.noteId);
  removeQueuedFiles();
  response.status(204).end();
});
api.get('/note-attachments/:id', (request, response) => {
  sendAttachment(response, store.noteAttachment(request.params.id), request.query.download === '1');
});

api.get('/tasks/:id/export/:format', (request, response) => {
  const task = store.exportTask(request.params.id);
  const bundle = taskBundle(task);
  if (request.params.format === 'markdown') {
    return response.type('text/plain; charset=utf-8').send(bundle.markdown);
  }
  if (request.params.format === 'zip') return sendZip(response, fileDirectory, task, bundle);
  throw new RequestError(404, 'Формат экспорта не найден.');
});
api.use((_request, _response, next) => next(new RequestError(404, 'Действие не найдено.')));

if (process.argv.includes('--dev')) {
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({ root, server: { middlewareMode: { server } } });
  app.use(vite.middlewares);
} else {
  app.use(express.static(join(root, 'dist'), { index: false }));
  app.get(['/', '/projects/:id'], (_request, response) => response.sendFile(join(root, 'dist', 'index.html')));
}

app.use((error, _request, response, next) => {
  if (response.headersSent) return next(error);
  if (error instanceof multer.MulterError) {
    const message = error.code === 'LIMIT_FILE_SIZE'
      ? 'Один файл может занимать до 500 МБ.'
      : 'За один раз можно добавить до 20 файлов.';
    return response.status(413).json({ error: message });
  }

  const status = error.status ?? 500;
  if (status >= 500) console.error(error);
  const message = error instanceof RequestError ? error.message : 'Не удалось выполнить действие.';
  response.status(status).json({ error: message, task: error.task });
});

let stopBackups;
let archiveTimer;
function archiveDue() {
  try { store.autoArchive(); }
  catch (error) { console.error('Не удалось обновить архив.',error); }
}

function shutdown() {
  stopBackups?.();
  clearInterval(archiveTimer);
  agentWorker.stop();
  server.close();
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

server.listen(serverPort, '127.0.0.1', () => {
  stopBackups = startBackups(dataPath);
  archiveDue();
  archiveTimer = setInterval(archiveDue,15 * 60 * 1000);
  archiveTimer.unref();
  agentWorker.start();
  console.log(`AI Task Manager · http://127.0.0.1:${server.address().port}`);
});
