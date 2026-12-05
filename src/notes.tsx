import { useEffect, useState } from 'react';
import { ArrowUpRight, FileText, Plus } from 'lucide-react';
import { errorMessage, get, type Note, type NoteSummary } from './api';
import { NoteEditor } from './note-editor';
import { ErrorMessage } from './shared';

const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium' });

export default function NotesScreen({ projectId }: { projectId: string }) {
  const [notes, setNotes] = useState<NoteSummary[]>();
  const [error, setError] = useState('');
  const [opening, setOpening] = useState(false);
  const [selected, setSelected] = useState<{ id: string; note?: Note }>();
  const path = `/projects/${projectId}/notes`;

  useEffect(() => {
    let current = true;
    get<NoteSummary[]>(path)
      .then((items) => { if (current) setNotes(items); })
      .catch((reason) => { if (current) setError(errorMessage(reason)); });
    return () => { current = false; };
  }, [path]);

  async function open(id: string) {
    setOpening(true);
    setError('');
    try {
      setSelected({ id, note: await get<Note>(`${path}/${id}`) });
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setOpening(false);
    }
  }

  function newNote() {
    setSelected({ id: crypto.randomUUID() });
  }

  return (
    <section className="notes-screen" aria-label="Заметки проекта">
      <ErrorMessage text={error} />
      {!notes && !error && <p className="loading" role="status">Загрузка заметок…</p>}
      {notes?.length === 0 && (
        <div className="notes-empty">
          <FileText size={29} strokeWidth={1.6} aria-hidden="true" />
          <p>Здесь будут заметки проекта</p>
          <button className="button primary" onClick={newNote}><Plus size={17} /> Новая заметка</button>
        </div>
      )}
      {!!notes?.length && (
        <>
          <div className="notes-actions">
            <button className="button primary" disabled={opening} onClick={newNote}><Plus size={17} /> Новая заметка</button>
          </div>
          <div className="notes-grid">
            {notes.map((note) => (
              <button className="note-card" key={note.id} disabled={opening} onClick={() => { void open(note.id); }}>
                <div className="note-card-heading">
                  <span>{note.title}</span>
                  <ArrowUpRight size={16} aria-hidden="true" />
                </div>
                {note.excerpt && <p className="note-excerpt">{note.excerpt}</p>}
                <time dateTime={new Date(note.updatedAt).toISOString()}>{date.format(note.updatedAt)}</time>
              </button>
            ))}
          </div>
        </>
      )}
      {selected && (
        <NoteEditor
          key={selected.id}
          projectId={projectId}
          noteId={selected.id}
          note={selected.note}
          onClose={() => setSelected(undefined)}
          onSaved={({ id, title, excerpt, updatedAt }) => {
            setNotes((current) => [{ id, title, excerpt, updatedAt }, ...(current ?? []).filter((item) => item.id !== id)]);
            setSelected(undefined);
          }}
          onDeleted={() => {
            setNotes((current) => current?.filter((item) => item.id !== selected.id));
            setSelected(undefined);
          }}
        />
      )}
    </section>
  );
}
