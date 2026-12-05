import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, useEditorState } from '@tiptap/react';
import { Bold, Download, FileText, Heading2, Italic, List, ListOrdered, Paperclip, Quote, Trash2, Underline, X } from 'lucide-react';
import { NoteAttachment, NoteText } from '../shared/note-schema';
import { errorMessage, removeNote, saveNote, type Note } from './api';
import { ErrorMessage, Modal } from './shared';

interface Media {
  filename: string;
  mime: string;
  url: string;
  download: string;
  file?: File;
}

const blankNote = { type: 'doc', content: [{ type: 'paragraph' }] };

export function NoteEditor({ projectId, noteId, note, onClose, onSaved, onDeleted }: {
  projectId: string;
  noteId: string;
  note?: Note;
  onClose: () => void;
  onSaved: (note: Note) => void;
  onDeleted: () => void;
}) {
  const [title, setTitle] = useState(note?.title ?? '');
  const [bodyChanged, setBodyChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const [media] = useState(() => new Map<string, Media>((note?.attachments ?? []).map((file) => {
    const url = `/api/note-attachments/${file.id}`;
    return [file.id, { filename: file.filename, mime: file.mime, url, download: url + '?download=1' }];
  })));

  const extensions = useMemo(() => [NoteText, NoteAttachment.extend({
    addNodeView() {
      return ReactNodeViewRenderer(({ node, deleteNode, editor }) => (
        <InlineMedia media={media.get(node.attrs.id)} onRemove={() => {
          if (editor.isEditable) deleteNode();
        }} />
      ));
    },
  })], [media]);

  const editor = useEditor({
    extensions,
    content: note?.content ?? blankNote,
    onUpdate: () => setBodyChanged(true),
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-label': 'Текст заметки',
        'aria-multiline': 'true',
        class: 'note-paper',
      },
      handlePaste: (_view, event) => {
        const files = Array.from(event.clipboardData?.files ?? []);
        if (!files.length) return false;
        insertFiles(files);
        return true;
      },
      handleDrop: (view, event) => {
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (!files.length) return false;
        const point = view.posAtCoords({ left: event.clientX, top: event.clientY });
        insertFiles(files, point?.pos);
        return true;
      },
    },
  });

  const formats = useEditorState({
    editor,
    selector: ({ editor }) => ({
      heading: editor.isActive('heading', { level: 2 }),
      bold: editor.isActive('bold'),
      italic: editor.isActive('italic'),
      underline: editor.isActive('underline'),
      bullets: editor.isActive('bulletList'),
      numbers: editor.isActive('orderedList'),
      quote: editor.isActive('blockquote'),
    }),
  });

  useEffect(() => {
    editor?.setEditable(!busy, false);
  }, [busy, editor]);

  useEffect(() => () => {
    for (const item of media.values()) {
      if (item.file) URL.revokeObjectURL(item.url);
    }
  }, [media]);

  function pendingFiles() {
    const files = new Map<string, File>();
    editor?.state.doc.descendants((node) => {
      if (node.type.name !== NoteAttachment.name) return;
      const file = media.get(node.attrs.id)?.file;
      if (file) files.set(node.attrs.id, file);
    });
    return Array.from(files, ([id, file]) => ({ id, file }));
  }

  function insertFiles(files: File[], position?: number) {
    if (!editor?.isEditable || busy || !files.length) return;
    setError('');
    if (pendingFiles().length + files.length > 20) {
      setError('За одно сохранение можно вставить до 20 новых файлов.');
      return;
    }
    const large = files.find((file) => file.size >= 500 * 1024 * 1024);
    if (large) {
      setError(`Файл «${large.name}» превышает допустимый размер.`);
      return;
    }
    const nodes = files.map((file) => {
      const id = crypto.randomUUID();
      const url = URL.createObjectURL(file);
      media.set(id, { filename: file.name, mime: file.type, url, download: url, file });
      return { type: NoteAttachment.name, attrs: { id } };
    });

    const inserted = editor.chain().focus().insertContentAt(
      position ?? editor.state.selection.to,
      [...nodes, { type: 'paragraph' }],
    ).run();
    if (!inserted) {
      for (const node of nodes) {
        const item = media.get(node.attrs.id);
        if (item) URL.revokeObjectURL(item.url);
        media.delete(node.attrs.id);
      }
      setError('Не удалось вставить файлы в эту часть заметки.');
    }
  }

  function close() {
    if (busy) return;
    const dirty = bodyChanged || title !== (note?.title ?? '');
    if (!dirty || window.confirm('Закрыть заметку без сохранения изменений?')) onClose();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!editor || busy || !title.trim()) return;
    setBusy(true);
    setError('');
    try {
      onSaved(await saveNote(projectId, noteId, !note, { title, content: editor.getJSON() }, pendingFiles()));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function deleteNote() {
    if (!note || busy || !window.confirm(`Удалить заметку «${note.title}» и её вложения?`)) return;
    setBusy(true);
    setError('');
    try {
      await removeNote(projectId, note.id);
      onDeleted();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  const tools = [
    { name: 'Заголовок', icon: Heading2, active: formats.heading, apply: () => editor.chain().focus().toggleHeading({ level: 2 }).run() },
    { name: 'Полужирный', icon: Bold, active: formats.bold, apply: () => editor.chain().focus().toggleBold().run() },
    { name: 'Курсив', icon: Italic, active: formats.italic, apply: () => editor.chain().focus().toggleItalic().run() },
    { name: 'Подчёркнутый', icon: Underline, active: formats.underline, apply: () => editor.chain().focus().toggleUnderline().run() },
    { name: 'Маркированный список', icon: List, active: formats.bullets, apply: () => editor.chain().focus().toggleBulletList().run() },
    { name: 'Нумерованный список', icon: ListOrdered, active: formats.numbers, apply: () => editor.chain().focus().toggleOrderedList().run() },
    { name: 'Цитата', icon: Quote, active: formats.quote, apply: () => editor.chain().focus().toggleBlockquote().run() },
  ];

  return (
    <Modal className="note-modal" title={note ? 'Заметка' : 'Новая заметка'} onClose={close}>
      <form className="note-editor" onSubmit={(event) => { void submit(event); }}>
        <label className="note-title">
          <span>Название</span>
          <input autoFocus required maxLength={160} placeholder="Название заметки" value={title} disabled={busy} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <div className="note-canvas">
          <div className="note-toolbar" role="group" aria-label="Форматирование заметки">
            {tools.map(({ name, icon: Icon, active, apply }) => (
              <button key={name} type="button" className="icon-button" aria-label={name} title={name} aria-pressed={active}
                disabled={busy} onMouseDown={(event) => event.preventDefault()} onClick={apply}>
                <Icon size={17} />
              </button>
            ))}
            <button type="button" className="button quiet note-attach" disabled={busy} onClick={() => input.current?.click()}>
              <Paperclip size={16} /> Вставить файл
            </button>
            <input type="file" multiple hidden ref={input} onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              insertFiles(files);
            }} />
          </div>
          <EditorContent editor={editor} />
        </div>
        <ErrorMessage text={error} />
        <div className="form-actions note-actions">
          {note && <button type="button" className="button quiet delete-action" disabled={busy} onClick={() => { void deleteNote(); }}>
            <Trash2 size={16} /> Удалить заметку
          </button>}
          <button type="button" className="button secondary" disabled={busy} onClick={close}>Закрыть</button>
          <button className="button primary" disabled={busy || !title.trim()}>Сохранить</button>
        </div>
      </form>
    </Modal>
  );
}

function InlineMedia({ media, onRemove }: { media?: Media; onRemove: () => void }) {
  const [failed, setFailed] = useState(false);
  const preview = media && !failed;
  return (
    <NodeViewWrapper className="note-media" contentEditable={false}>
      {preview && media.mime.startsWith('image/') && media.mime !== 'image/svg+xml' && (
        <img src={media.url} alt={media.filename} loading="lazy" onError={() => setFailed(true)} />
      )}
      {preview && media.mime.startsWith('video/') && (
        <video src={media.url} controls preload="metadata" aria-label={media.filename} onError={() => setFailed(true)} />
      )}
      {preview && media.mime.startsWith('audio/') && (
        <audio src={media.url} controls preload="metadata" aria-label={media.filename} onError={() => setFailed(true)} />
      )}
      <div className="note-media-bar">
        <FileText size={17} aria-hidden="true" />
        <span title={media?.filename}>{media?.filename ?? 'Файл недоступен'}</span>
        {media && <a className="icon-button" href={media.download} download={media.filename} aria-label={`Скачать ${media.filename}`}><Download size={16} /></a>}
        <button type="button" className="icon-button danger" aria-label={`Убрать ${media?.filename ?? 'вложение'}`} onClick={onRemove}><X size={16} /></button>
      </div>
    </NodeViewWrapper>
  );
}
