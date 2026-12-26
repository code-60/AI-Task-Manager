import { createHash } from 'node:crypto';
import { createReadStream, openSync, closeSync, readSync } from 'node:fs';
import { join } from 'node:path';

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

export function migrateFiles(db, all, run, fileDirectory) {
  const names = all('PRAGMA table_info(attachments)').map((row) => row.name);
  if (!names.includes('private')) db.exec('ALTER TABLE attachments ADD COLUMN private INTEGER NOT NULL DEFAULT 0');
  if (!names.includes('sha256')) db.exec('ALTER TABLE attachments ADD COLUMN sha256 TEXT');
  if (!fileDirectory) return;
  for (const file of all('SELECT id,storedName FROM attachments WHERE sha256 IS NULL')) {
    try {
      run('UPDATE attachments SET sha256=? WHERE id=?',hashOriginal(join(fileDirectory,file.storedName)),file.id);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      console.warn('Не найден оригинал вложения',file.id);
    }
  }
}
