import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Layers2, X } from 'lucide-react';
import type { ProjectColor } from './api';

export function ProjectGlyph({ color, large = false }: { color: ProjectColor; large?: boolean }) {
  return <span className={`project-glyph tone-${color}${large ? ' project-glyph-large' : ''}`}><Layers2 size={large ? 24 : 19} aria-hidden="true" /></span>;
}

export function Modal({ title, children, onClose, wide = false, actions, className }: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  actions?: ReactNode;
  className?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      className={['modal', wide && 'modal-wide', className].filter(Boolean).join(' ')}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header className="modal-header">
        <h2 id={titleId}>{title}</h2>
        <div className="modal-actions">
          {actions}
          <button type="button" className="icon-button" aria-label="Закрыть" onClick={onClose}><X size={19} /></button>
        </div>
      </header>
      {children}
    </dialog>
  );
}

export function ErrorMessage({ text }: { text: string }) {
  return text ? <p className="error" role="alert">{text}</p> : null;
}
