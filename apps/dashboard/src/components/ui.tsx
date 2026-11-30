/** Small building blocks: buttons, fields, sections, states, skeletons, relative time. */
import {
  useId,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactElement,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { isApiError } from '../api/client.ts';
import { useI18n } from '../i18n/index.tsx';
import { Icon, type IconKey } from './Icon.tsx';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'approve';

export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  busy,
  children,
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  size?: 'sm' | 'md';
  icon?: IconKey;
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      className={`btn btn--${variant} btn--${size}${className ? ` ${className}` : ''}`}
      aria-busy={busy || undefined}
      {...rest}
      disabled={rest.disabled || busy}
    >
      {busy ? <span className="spinner" aria-hidden="true" /> : icon ? <Icon name={icon} size={16} /> : null}
      {children}
    </button>
  );
}

/** A label, the control, a hint and an error, wired together for screen readers. */
export function Field({
  label,
  hint,
  error,
  optional,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  optional?: boolean;
  children: (props: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean }) => ReactElement;
  className?: string;
}) {
  const { t } = useI18n();
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <div className={`field${error ? ' field--error' : ''}${className ? ` ${className}` : ''}`}>
      <label htmlFor={id} className="field__label">
        {label}
        {optional && <span className="field__optional"> ({t.app.optional})</span>}
      </label>
      {children({ id, 'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined })}
      {hint && (
        <p id={hintId} className="field__hint">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} className="field__error">
          <Icon name="alert" size={14} />
          {error}
        </p>
      )}
    </div>
  );
}

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`input${props.className ? ` ${props.className}` : ''}`} />;
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className="select">
      <select {...props} className="select__control" />
      <Icon name="chevronDown" size={14} />
    </span>
  );
}

export function Textarea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={`input textarea${props.className ? ` ${props.className}` : ''}`} />;
}

export function PageHeader({ title, lead, actions }: { title: ReactNode; lead?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-header">
      <div className="page-header__text">
        <h1>{title}</h1>
        {lead && <p className="lead">{lead}</p>}
      </div>
      {actions && <div className="page-header__actions">{actions}</div>}
    </header>
  );
}

export function Section({
  title,
  lead,
  actions,
  children,
  id,
  flush,
}: {
  title?: ReactNode;
  lead?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  id?: string;
  flush?: boolean;
}) {
  const headingId = useId();
  return (
    <section className={`panel${flush ? ' panel--flush' : ''}`} aria-labelledby={title ? headingId : undefined} id={id}>
      {(title || actions) && (
        <div className="panel__head">
          <div>
            {title && (
              <h2 id={headingId} className="panel__title">
                {title}
              </h2>
            )}
            {lead && <p className="panel__lead">{lead}</p>}
          </div>
          {actions && <div className="panel__actions">{actions}</div>}
        </div>
      )}
      <div className="panel__body">{children}</div>
    </section>
  );
}

export function EmptyState({
  icon = 'list',
  title,
  children,
  action,
}: {
  icon?: IconKey;
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <span className="empty__icon">
        <Icon name={icon} size={20} />
      </span>
      <p className="empty__title">{title}</p>
      {children && <div className="empty__body">{children}</div>}
      {action && <div className="empty__action">{action}</div>}
    </div>
  );
}

export function errorMessage(error: unknown, t: ReturnType<typeof useI18n>['t']): string {
  if (isApiError(error)) {
    if (error.status === 0) return t.app.networkError;
    if (error.status === 403) return error.message || t.app.forbidden;
    return error.message;
  }
  return error instanceof Error ? error.message : t.app.errorTitle;
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { t } = useI18n();
  const forbidden = isApiError(error) && error.status === 403;
  const notFound = isApiError(error) && error.status === 404;
  return (
    <div className="state state--error" role="alert">
      <Icon name={forbidden ? 'lock' : 'alert'} size={20} />
      <div>
        <p className="state__title">{notFound ? t.app.notFound : forbidden ? t.app.forbidden : t.app.errorTitle}</p>
        <p className="state__body">{notFound ? t.app.notFoundHint : errorMessage(error, t)}</p>
        {onRetry && !forbidden && !notFound && (
          <Button size="sm" onClick={onRetry} icon="chevronRight">
            {t.app.retry}
          </Button>
        )}
      </div>
    </div>
  );
}

export function Notice({
  tone,
  title,
  children,
  icon,
}: {
  tone: 'failed' | 'attention' | 'info' | 'passed' | 'manual';
  title?: ReactNode;
  children?: ReactNode;
  icon?: IconKey;
}) {
  const fallback: IconKey =
    tone === 'failed'
      ? 'cross'
      : tone === 'attention'
        ? 'alert'
        : tone === 'passed'
          ? 'check'
          : tone === 'manual'
            ? 'hand'
            : 'info';
  return (
    <div className={`notice notice--${tone}`} role={tone === 'failed' || tone === 'attention' ? 'alert' : 'status'}>
      <Icon name={icon ?? fallback} size={18} />
      <div className="notice__text">
        {title && <p className="notice__title">{title}</p>}
        {children && <div className="notice__body">{children}</div>}
      </div>
    </div>
  );
}

export function Skeleton({ lines = 3, height }: { lines?: number; height?: number }) {
  const { t } = useI18n();
  return (
    <div className="skeleton" role="status" aria-live="polite">
      <span className="visually-hidden">{t.app.loading}</span>
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} className="skeleton__line" style={{ width: `${92 - ((i * 17) % 40)}%`, height }} />
      ))}
    </div>
  );
}

export function SkeletonRows({ rows = 6 }: { rows?: number }) {
  const { t } = useI18n();
  return (
    <div className="skeleton skeleton--rows" role="status">
      <span className="visually-hidden">{t.app.loading}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton__row">
          <span className="skeleton__pill" />
          <span className="skeleton__line" style={{ width: `${70 - ((i * 13) % 30)}%` }} />
          <span className="skeleton__line skeleton__line--short" />
        </div>
      ))}
    </div>
  );
}

export function RelativeTime({ iso }: { iso: string | null | undefined }) {
  const { fmt } = useI18n();
  if (!iso) return null;
  return (
    <time dateTime={iso} title={fmt.dateTime(iso)}>
      {fmt.relative(iso)}
    </time>
  );
}

export function Mono({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <code className="mono" title={title}>
      {children}
    </code>
  );
}
