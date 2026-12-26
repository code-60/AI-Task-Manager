import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';

const escapeMarkdown = (text) => text.replace(/[\`*_{}\[\]<>]/g, '\\$&').replace(/\r?\n/g, ' ');

export function noteText(node, files) {
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'text') return node.text;
  if (node.type === 'noteAttachment') return files.get(node.attrs.id) ?? '';
  const separator = ['paragraph', 'heading'].includes(node.type) ? '' : '\n';
  return (node.content ?? []).map((child) => noteText(child, files)).join(separator);
}

function archiveName(name) {
  const safe = name.replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_').trim().replace(/^\.+/, '');
  return safe.slice(0, 140) || 'file';
}

export function taskBundle(task) {
  const files = task.attachments.map((attachment, index) => ({
    ...attachment,
    path: `attachments/${String(index + 1).padStart(2, '0')}-${archiveName(attachment.filename)}`,
  }));
  const lines = [`# ${escapeMarkdown(task.title)}`];

  if (task.description.trim()) lines.push('', '## Описание', '', task.description);
  if (files.length) {
    lines.push('', '## Вложения', '');
    for (const file of files) {
      const path = file.path.split('/').map(encodeURIComponent).join('/');
      const caption = file.caption ? ` — ${escapeMarkdown(file.caption)}` : '';
      lines.push(`- [${escapeMarkdown(file.filename)}](<${path}>)${caption}`);
    }
  }
  return { markdown: lines.join('\n') + '\n', files };
}

export async function sendZip(response, fileDirectory, task, bundle) {
  const zip = new ZipFile();
  zip.once('error', (error) => zip.outputStream.destroy(error));
  zip.addBuffer(Buffer.from(bundle.markdown), 'TASK.md');
  for (const file of bundle.files) {
    zip.addFile(join(fileDirectory, file.storedName), file.path, { compress: false });
  }
  response.attachment(`${archiveName(task.title)}.zip`);
  const finished = pipeline(zip.outputStream, response);
  zip.end();
  await finished;
}
