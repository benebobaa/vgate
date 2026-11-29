/**
 * The files a person looks at. Screenshots render as images (grid + lightbox), videos in <video>, plain text and
 * JSON can be opened as text; everything else (HTML reports, SVG, XML, PDF, traces) is a download link only.
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { fileUrl } from '../../api/client.ts';
import type { RunFile } from '../../api/types.ts';
import { artifactLabel, displayOf, fileName, gallery, MAX_TEXT_PREVIEW } from '../../evidence/files.ts';
import { Icon, type IconKey } from '../../components/Icon.tsx';
import { JsonViewer } from '../../components/JsonViewer.tsx';
import { Lightbox } from '../../components/Lightbox.tsx';
import { EmptyState, ErrorState, Skeleton } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';

const KIND_ICON: Record<string, IconKey> = {
  screenshot: 'image',
  video: 'film',
  trace: 'search',
  log: 'terminal',
  junit: 'list',
  report: 'file',
  other: 'file',
};

/** The parsed value, or undefined when it is not valid JSON (then it is shown as text). */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function TextPreview({ runId, file }: { runId: string; file: RunFile }) {
  const text = useQuery({
    queryKey: ['file', runId, file.sha256],
    queryFn: async () => {
      const response = await fetch(fileUrl(runId, file.sha256), { credentials: 'same-origin' });
      if (!response.ok) throw new Error(`${response.status}`);
      return response.text();
    },
    staleTime: Infinity,
  });
  if (text.isPending) return <Skeleton lines={4} />;
  if (text.isError) return <ErrorState error={text.error} onRetry={() => void text.refetch()} />;
  const parsed = file.mediaType.startsWith('application/json') ? parseJson(text.data) : undefined;
  if (parsed !== undefined) return <JsonViewer value={parsed} label={fileName(file.path)} />;
  return <pre className="text-preview">{text.data}</pre>;
}

function FileRow({ runId, file }: { runId: string; file: RunFile }) {
  const { t, fmt } = useI18n();
  const [open, setOpen] = useState(false);
  const display = displayOf(file.mediaType);
  const kind = file.kind ?? 'other';
  const canPreview = display === 'text' && file.size <= MAX_TEXT_PREVIEW;
  return (
    <li className="file">
      <div className="file__row">
        <span className="file__icon">
          <Icon name={KIND_ICON[kind] ?? 'file'} size={16} />
        </span>
        <div className="file__main">
          <p className="file__name">{fileName(file.path)}</p>
          <p className="file__meta">
            <span>{t.evidence.kinds[kind]}</span>
            <span>{fmt.bytes(file.size)}</span>
            {file.test && <span className="file__test">{file.test}</span>}
          </p>
          {display === 'download' && <p className="file__note">{t.evidence.downloadOnly}</p>}
        </div>
        <div className="file__actions">
          {canPreview && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              {open ? t.evidence.hideText : t.evidence.viewText}
            </button>
          )}
          <a
            className="btn btn--secondary btn--sm"
            href={fileUrl(runId, file.sha256, true)}
            download={fileName(file.path)}
          >
            <Icon name="download" size={15} />
            {t.app.download}
            <span className="visually-hidden"> {fileName(file.path)}</span>
          </a>
        </div>
      </div>
      {open && canPreview && (
        <div className="file__preview">
          <TextPreview runId={runId} file={file} />
        </div>
      )}
      {display === 'text' && !canPreview && <p className="file__note">{t.evidence.textTooLarge}</p>}
    </li>
  );
}

export function Evidence({ runId, files }: { runId: string; files: RunFile[] }) {
  const { t } = useI18n();
  const { images, videos, others } = gallery(files);
  const [index, setIndex] = useState<number | null>(null);
  const [opener, setOpener] = useState<HTMLElement | null>(null);

  if (images.length + videos.length + others.length === 0)
    return <EmptyState icon="image" title={t.evidence.noEvidence} />;

  return (
    <div className="evidence">
      {images.length > 0 && (
        <section aria-labelledby="ev-shots">
          <h3 id="ev-shots" className="sub-title">
            {t.evidence.screenshots} <span className="count">{images.length}</span>
          </h3>
          <ul className="shots">
            {images.map((file, i) => (
              <li key={file.sha256 + file.path} className="shot">
                <button
                  type="button"
                  className="shot__btn"
                  onClick={(event) => {
                    setOpener(event.currentTarget);
                    setIndex(i);
                  }}
                  aria-label={t.evidence.openImage(artifactLabel(file))}
                >
                  <img src={fileUrl(runId, file.sha256)} alt="" loading="lazy" decoding="async" />
                </button>
                <p className="shot__caption" title={file.path}>
                  {artifactLabel(file)}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}
      {videos.length > 0 && (
        <section aria-labelledby="ev-videos">
          <h3 id="ev-videos" className="sub-title">
            {t.evidence.videos} <span className="count">{videos.length}</span>
          </h3>
          <ul className="videos">
            {videos.map((file) => (
              <li key={file.sha256 + file.path} className="video">
                <video controls preload="metadata" src={fileUrl(runId, file.sha256)} aria-label={artifactLabel(file)} />
                <p className="shot__caption">{artifactLabel(file)}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
      {others.length > 0 && (
        <section aria-labelledby="ev-files">
          <h3 id="ev-files" className="sub-title">
            {t.evidence.files} <span className="count">{others.length}</span>
          </h3>
          <ul className="files">
            {others.map((file) => (
              <FileRow key={file.sha256 + file.path} runId={runId} file={file} />
            ))}
          </ul>
        </section>
      )}
      <Lightbox
        runId={runId}
        images={images}
        index={index}
        onIndex={setIndex}
        onClose={() => {
          setIndex(null);
          opener?.focus();
        }}
      />
    </div>
  );
}
