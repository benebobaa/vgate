/** Full-screen screenshot viewer: ← and → move, Esc closes, focus returns to the thumbnail that opened it. */
import { useEffect, useRef } from 'react';
import { fileUrl } from '../api/client.ts';
import type { RunFile } from '../api/types.ts';
import { artifactLabel, fileName } from '../evidence/files.ts';
import { useI18n } from '../i18n/index.tsx';
import { Icon } from './Icon.tsx';

export function Lightbox({
  runId,
  images,
  index,
  onIndex,
  onClose,
}: {
  runId: string;
  images: RunFile[];
  index: number | null;
  onIndex: (index: number) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const open = index !== null;
  const current = index !== null ? images[index] : undefined;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (index === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        onIndex((index + 1) % images.length);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        onIndex((index - 1 + images.length) % images.length);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, images.length, onIndex]);

  return (
    <dialog
      ref={ref}
      className="lightbox"
      aria-label={t.evidence.lightbox}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      {current && index !== null && (
        <div className="lightbox__inner">
          <div className="lightbox__bar">
            <div className="lightbox__meta">
              <p className="lightbox__name">{fileName(current.path)}</p>
              {current.test && <p className="lightbox__test">{current.test}</p>}
            </div>
            <span className="lightbox__pos" aria-live="polite">
              {t.evidence.position(index + 1, images.length)}
            </span>
            <a className="icon-btn" href={fileUrl(runId, current.sha256, true)} aria-label={t.app.download} download>
              <Icon name="download" size={18} />
            </a>
            <button type="button" className="icon-btn" onClick={onClose} aria-label={t.app.close} autoFocus>
              <Icon name="cross" size={18} />
            </button>
          </div>
          <div className="lightbox__stage">
            {images.length > 1 && (
              <button
                type="button"
                className="lightbox__nav lightbox__nav--prev"
                onClick={() => onIndex((index - 1 + images.length) % images.length)}
                aria-label={t.evidence.prev}
              >
                <Icon name="chevronLeft" size={22} />
              </button>
            )}
            <img src={fileUrl(runId, current.sha256)} alt={artifactLabel(current)} />
            {images.length > 1 && (
              <button
                type="button"
                className="lightbox__nav lightbox__nav--next"
                onClick={() => onIndex((index + 1) % images.length)}
                aria-label={t.evidence.next}
              >
                <Icon name="chevronRight" size={22} />
              </button>
            )}
          </div>
          <p className="lightbox__hint">{t.evidence.keyboardHint}</p>
        </div>
      )}
    </dialog>
  );
}
