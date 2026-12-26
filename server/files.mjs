import { createHash } from 'node:crypto';
import { createReadStream, openSync, closeSync, readSync, lstatSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

// Hidden directories remain excluded except for Claude's worktree container.
export function allowedPathSegments(path) {
  const parts = path.split(sep);
  return parts.every((part, i) => !part.startsWith('.') ||
    (part === '.claude' && parts[i + 1] === 'worktrees'));
}

export function attachmentSourceAllowed(project, file, dataDirectory) {
  if (file === dataDirectory || file.startsWith(dataDirectory + sep)) return false;
  if (/\.(key|pem|p12|pfx)$/i.test(file)) return false;
  return [project.codeDirectory, ...project.attachmentDirectories].some((root) => {
    const path = relative(root, file);
    return path && !isAbsolute(path) && allowedPathSegments(path);
  });
}

export async function hashUpload(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function hashOriginal(path) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 256);
  try {
    for (let n; (n = readSync(fd,buffer,0,buffer.length,null));) hash.update(buffer.subarray(0,n));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

// Cache only hashes already checked on disk. An external edit changes the stat
// fingerprint, even when the file name and size stay the same.
const verified = new Map();
export function matchesOriginal(directory, file) {
  if (!directory || !file.sha256) return false;
  const path = join(directory,file.storedName);
  try {
    const info = lstatSync(path,{bigint:true});
    if (!info.isFile() || info.size !== BigInt(file.size)) return false;
    const key = [info.ino,info.ctimeNs,info.mtimeNs,file.sha256].join('/');
    if (verified.get(path) === key) return true;
    if (hashOriginal(path) !== file.sha256) return false;
    if (verified.size >= 1024) verified.clear();
    verified.set(path,key);
    return true;
  } catch {
    return false;
  }
}

export function migrateFiles(db, all, run, fileDirectory) {
  // stdio clients opened before the upgrade still read "attachments" directly.
  // Keep that read interface public-only, including lookups by attachment id.
  if (all("SELECT 1 FROM sqlite_schema WHERE name='attachments' AND type='table'").length) {
    db.exec('ALTER TABLE attachments RENAME TO task_files');
  }
  const names = all('PRAGMA table_info(task_files)').map((row) => row.name);
  if (!names.includes('private')) db.exec('ALTER TABLE task_files ADD COLUMN private INTEGER NOT NULL DEFAULT 0');
  if (!names.includes('sha256')) db.exec('ALTER TABLE task_files ADD COLUMN sha256 TEXT');
  db.exec(`
    CREATE INDEX IF NOT EXISTS attachments_by_task ON task_files(taskId);
    CREATE VIEW IF NOT EXISTS attachments AS SELECT rowid AS rowid,* FROM task_files WHERE private=0;
  `);
  if (!fileDirectory) return;
  for (const file of all('SELECT id,storedName FROM task_files WHERE sha256 IS NULL')) {
    try {
      run('UPDATE task_files SET sha256=? WHERE id=?',hashOriginal(join(fileDirectory,file.storedName)),file.id);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      console.warn('Не найден оригинал вложения',file.id);
    }
  }
}
