import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { sendZip, taskBundle } from './export.mjs';
import { openStore, projectColors, RequestError } from './store.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataPath = resolve(process.env.AI_TASK_DATA_DIR || join(root, '.data'));
const fileDirectory = join(dataPath, 'attachments');
const serverPort = Number(process.env.AI_TASK_PORT ?? 4317);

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
const app = express();
const server = createServer(app);
const api = express.Router();
app.disable('x-powered-by');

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

function projectFields(body) {
  const name = readText(body?.name, 'Название проекта', 100, true);
  const description = readText(body?.description, 'Описание проекта', 500);
  const color = body?.color ?? 'clay';
  if (!projectColors.includes(color)) throw new RequestError(400, 'Выберите цвет проекта.');
  return { name, description, color };
}

api.get('/projects', (_request, response) => response.json(store.projects()));
api.post('/projects', (request, response) => {
  response.status(201).json(store.createProject(projectFields(request.body)));
});
api.get('/projects/:id', (request, response) => response.json(store.board(request.params.id)));
api.patch('/projects/:id', (request, response) => {
  response.json(store.editProject(request.params.id, projectFields(request.body)));
});

api.post('/projects/:id/columns', (request, response) => {
  const name = readText(request.body?.name, 'Название колонки', 60, true);
  response.status(201).json(store.createColumn(request.params.id, name));
});
api.patch('/columns/:id', (request, response) => {
  const name = readText(request.body?.name, 'Название колонки', 60, true);
  response.json(store.editColumn(request.params.id, name));
});
api.post('/columns/:id/tasks', (request, response) => {
  const title = readText(request.body?.title, 'Название задачи', 180, true);
  response.status(201).json(store.createTask(request.params.id, title));
});

api.get('/tasks/:id', (request, response) => response.json(store.taskDetails(request.params.id)));
api.patch('/tasks/:id', (request, response) => {
  const title = readText(request.body?.title, 'Название задачи', 180, true);
  const description = typeof request.body?.description === 'string' ? request.body.description : '';
  if (description.length > 100_000) throw new RequestError(400, 'Описание задачи вмещает до 100000 символов.');
  response.json(store.editTask(request.params.id, { title, description }));
});
api.patch('/tasks/:id/position', (request, response) => {
  const columnId = readText(request.body?.columnId, 'Колонка', 36, true);
  const beforeId = readText(request.body?.beforeId, 'Следующая задача', 36) || null;
  response.json(store.moveTask(request.params.id, columnId, beforeId));
});

const upload = multer({
  storage: multer.diskStorage({
    destination: fileDirectory,
    filename: (_request, _file, callback) => callback(null, randomUUID()),
  }),
  defParamCharset: 'utf8',
  limits: { files: 20, fileSize: 500 * 1024 * 1024, fields: 0 },
  fileFilter: (_request, file, callback) => {
    if (allowedMedia.has(file.mimetype)) {
      callback(null, true);
    } else {
      callback(new RequestError(415, 'Поддерживаются фотографии, видео и аудиофайлы.'));
    }
  },
});

api.post('/tasks/:id/attachments', (request, _response, next) => {
  store.taskDetails(request.params.id);
  next();
}, upload.array('files', 20), (request, response) => {
  if (!request.files?.length) throw new RequestError(400, 'Добавьте хотя бы один файл.');
  let updated;
  try {
    updated = store.addAttachments(request.params.id, request.files.map((file) => ({
      filename: readText(file.originalname, 'Имя файла', 255, true),
      storedName: file.filename,
      mime: file.mimetype,
      size: file.size,
    })));
  } catch (error) {
    for (const file of request.files) rmSync(file.path, { force: true });
    throw error;
  }
  response.status(201).json(updated);
});
api.get('/attachments/:id', (request, response) => {
  const file = store.attachment(request.params.id);
  response.set({
    'Content-Type': file.mime,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  if (request.query.download === '1') response.attachment(file.filename).type(file.mime);
  response.sendFile(file.storedName, { root: fileDirectory });
});
api.patch('/attachments/:id', (request, response) => {
  const caption = readText(request.body?.caption, 'Подпись', 500);
  response.json(store.editAttachment(request.params.id, caption));
});
api.delete('/attachments/:id', (request, response) => {
  const file = store.attachment(request.params.id);
  rmSync(join(fileDirectory, file.storedName), { force: true });
  store.removeAttachment(file.id);
  response.status(204).end();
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
  response.status(status).json({ error: message });
});

server.listen(serverPort, '127.0.0.1', () => {
  console.log(`AI Task Manager · http://127.0.0.1:${server.address().port}`);
});
