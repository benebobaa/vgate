import { useState } from 'react';
import { useI18n } from '../i18n/index.tsx';
import { Icon } from './Icon.tsx';

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard API blocked (insecure origin): fall back to a selection copy.
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

/** A command or secret shown as text with a copy button. */
export function CopyField({ value, label, secret }: { value: string; label?: string; secret?: boolean }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className={`copy${secret ? ' copy--secret' : ''}`}>
      {label && <p className="copy__label">{label}</p>}
      <div className="copy__row">
        <code className="copy__value" tabIndex={0}>
          {value}
        </code>
        <button
          type="button"
          className="copy__btn"
          onClick={() => {
            void copyText(value).then((ok) => {
              if (!ok) return;
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1800);
            });
          }}
          aria-label={label ? `${t.app.copy}: ${label}` : t.app.copy}
        >
          <Icon name={copied ? 'check' : 'copy'} size={15} />
          <span aria-live="polite">{copied ? t.app.copied : t.app.copy}</span>
        </button>
      </div>
    </div>
  );
}
