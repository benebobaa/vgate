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

  const value = useMemo<I18n>(() => {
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
  }, [locale, setLocale, adoptUserLocale]);

  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useI18n(): I18n {
  const value = useContext(Context);
  if (!value) throw new Error('useI18n outside I18nProvider');
  return value;
}
