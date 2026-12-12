import type { Locale } from '../../api/types.ts';

/** The print view of a change's trust receipt, in a language of its own. */
export function receiptPrintPath(slug: string, changeId: string, lang?: Locale): string {
  const base = `/p/${encodeURIComponent(slug)}/changes/${encodeURIComponent(changeId)}/receipt/print`;
  return lang ? `${base}?lang=${lang}` : base;
}
