import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const copyFlags = constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL;

function dayOf(date) {
  const two = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

async function checksum(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function copyDatabase(sourcePath, targetPath) {
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    await backup(source, targetPath);
  } finally {
    source.close();
  }
}

function readFiles(database, check = false) {
  const db = new DatabaseSync(database, { readOnly: check });
  try {
    // The published SQLite file must be self-contained without WAL sidecars.
    if (!check) db.exec('PRAGMA journal_mode=DELETE');
    if (check && (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok'
        || db.prepare('PRAGMA foreign_key_check').get())) {
      throw new Error('Нарушена целостность восстановленной базы.');
    }
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_files'").get()
      ? 'task_files' : 'attachments';
    return db.prepare(`
      SELECT storedName, size, sha256 FROM ${table}
      UNION ALL SELECT storedName, size, NULL FROM note_attachments
      ORDER BY storedName
    `).all();
  } finally {
    db.close();
  }
}

async function copyAttachment(source, target, file) {
  const { storedName, size } = file;
  if (!storedName || basename(storedName) !== storedName || storedName === '.' || storedName === '..') {
    throw new Error('Недопустимое имя вложения.');
  }
  const original = join(source, 'attachments', storedName);
  const info = await lstat(original);
  if (!info.isFile() || info.size !== size) throw new Error('Проверьте файл вложения и его размер.');
  const destination = join(target, 'attachments', storedName);
  await copyFile(original, destination, copyFlags);
  return destination;
}

// Restore to an independent location. Never open the working DB for writes or
// trust the list of files in the manifest instead of the restored database.
export async function verifyBackup(path) {
  const manifest = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'));
  const database = join(path, 'tasks.sqlite');
  if (await checksum(database) !== manifest.database) throw new Error('Контрольная сумма базы не совпала.');
  const restored = await mkdtemp(join(path, '..', '.restore-'));
  try {
    const target = join(restored, 'tasks.sqlite');
    await copyDatabase(database, target);
    const files = readFiles(target, true);
    if (Object.keys(manifest.files).length !== files.length) throw new Error('Список вложений не совпал.');
    await mkdir(join(restored, 'attachments'), { mode: 0o700 });
    for (const file of files) {
      const restoredFile = await copyAttachment(path, restored, file);
      const digest = await checksum(restoredFile);
      if (digest !== manifest.files[file.storedName] || file.sha256 && digest !== file.sha256) {
        throw new Error('Контрольная сумма восстановленного вложения не совпала.');
      }
      await rm(restoredFile);
    }
    return { files: files.length, verifiedAt: Date.now() };
  } finally {
    await rm(restored, { recursive: true, force: true });
  }
}

export async function dailyBackup(dataPath, date = new Date()) {
  const root = join(dataPath, 'backups');
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) throw new Error('Проверьте папку резервных копий.');
  const path = join(root, dayOf(date));
  const existing = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    if (!existing.isDirectory()) throw new Error('Путь для копии за сегодня занят.');
    return verifyBackup(path);
  }

  const staging = await mkdtemp(join(root, '.backup-'));
  try {
    const database = join(staging, 'tasks.sqlite');
    await copyDatabase(join(dataPath, 'tasks.sqlite'), database);
    await mkdir(join(staging, 'attachments'), { mode: 0o700 });
    const files = Object.create(null);
    for (const file of readFiles(database)) {
      await copyAttachment(dataPath, staging, file);
      files[file.storedName] = file.sha256 || await checksum(join(dataPath, 'attachments', file.storedName));
    }
    const manifest = { createdAt: Date.now(), database: await checksum(database), files };
    await writeFile(join(staging, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
    const result = await verifyBackup(staging);
    await rename(staging, path);
    return result;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

let status = { state: 'pending' };
export function backupStatus() {
  return status;
}

export function startBackups(dataPath) {
  let completed;
  async function tick() {
    const now = new Date();
    if (status.state === 'running' || completed === dayOf(now)) return;
    status = { ...status, state: 'running' };
    try {
      const result = await dailyBackup(dataPath, now);
      completed = dayOf(now);
      status = { state: 'ok', ...result };
    } catch (error) {
      status = { ...status, state: 'error' };
      console.error('Не удалось проверить резервную копию. Новая попытка через 15 минут.', error);
    }
  }
  void tick();
  const timer = setInterval(tick, 15 * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
