import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Locale } from '../api/types.ts';
import {
  formatBytes,
  formatDate,
  formatDateTime,
  formatDuration,
  formatNumber,
  formatPercent,
  formatRelative,
} from '../lib/format.ts';
import type { Dict } from './en.ts';
import { DICTS, INTL_TAG, pickLocale, readStoredLocale, storeLocale } from './locale.ts';

interface I18n {
  locale: Locale;
  t: Dict;
  setLocale: (locale: Locale) => void;
  /** Adopt the signed-in account's locale (it wins over this device's choice). */
  adoptUserLocale: (locale: Locale | undefined) => void;
  fmt: {
    dateTime: (iso: string | null | undefined) => string;
    date: (iso: string) => string;
    relative: (iso: string | null | undefined) => string;
    number: (n: number, digits?: number) => string;
    percent: (ratio: number, digits?: number) => string;
    bytes: (n: number) => string;
    duration: (ms: number) => string;
  };
}

const Context = createContext<I18n | null>(null);

function i18nFor(locale: Locale, setLocale: I18n['setLocale'], adoptUserLocale: I18n['adoptUserLocale']): I18n {
  const tag = INTL_TAG[locale];
  return {
    locale,
    t: DICTS[locale],
    setLocale,
    adoptUserLocale,
    fmt: {
      dateTime: (iso) => formatDateTime(tag, iso),
      date: (iso) => formatDate(tag, iso),
      relative: (iso) => formatRelative(tag, iso),
      number: (n, digits) => formatNumber(tag, n, digits),
      percent: (ratio, digits) => formatPercent(tag, ratio, digits),
      bytes: (n) => formatBytes(tag, n),
      duration: (ms) => formatDuration(tag, ms),
    },
  };
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() =>
    pickLocale(readStoredLocale(), undefined, typeof navigator === 'undefined' ? [] : navigator.languages),
  );
  const setLocale = useCallback((next: Locale) => {
    storeLocale(next);
    setLocaleState(next);
  }, []);
  const adoptUserLocale = useCallback((userLocale: Locale | undefined) => {
    setLocaleState(pickLocale(readStoredLocale(), userLocale, navigator.languages));
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const value = useMemo<I18n>(() => i18nFor(locale, setLocale, adoptUserLocale), [locale, setLocale, adoptUserLocale]);

  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useI18n(): I18n {
  const value = useContext(Context);
  if (!value) throw new Error('useI18n outside I18nProvider');
  return value;
}

/**
 * A subtree in a language of its own, without touching the person's saved choice: the printed acceptance report is
 * written in the language its link names. Everything below reads `useI18n` as usual.
 */
export function LocaleOverride({ locale, children }: { locale: Locale; children: ReactNode }) {
  const outer = useI18n();
  const value = useMemo<I18n>(
    () => i18nFor(locale, outer.setLocale, outer.adoptUserLocale),
    [locale, outer.setLocale, outer.adoptUserLocale],
  );
  return (
    <Context.Provider value={value}>
      <div lang={locale} className="locale-scope">
        {children}
      </div>
    </Context.Provider>
  );
}
