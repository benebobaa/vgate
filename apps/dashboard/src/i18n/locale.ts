import type { Locale } from '../api/types.ts';
import { en, type Dict } from './en.ts';
import { id } from './id.ts';

export const LOCALES: readonly Locale[] = ['id', 'en'];
export const DICTS: Record<Locale, Dict> = { id, en };
export const LOCALE_KEY = 'vgate.locale';
/** The BCP 47 tag Intl formats with. */
export const INTL_TAG: Record<Locale, string> = { id: 'id-ID', en: 'en-GB' };
export const LOCALE_NAMES: Record<Locale, string> = { id: 'Bahasa Indonesia', en: 'English' };

export function isLocale(value: unknown): value is Locale {
  return value === 'id' || value === 'en';
}

/**
 * The locale to show: the signed-in person's account locale (saved on the server, so it follows them to any device),
 * else the one chosen on this device before signing in, else the browser's when it is Indonesian, else English.
 */
export function pickLocale(
  stored: string | null,
  userLocale: string | undefined,
  languages: readonly string[],
): Locale {
  if (isLocale(userLocale)) return userLocale;
  if (isLocale(stored)) return stored;
  if (languages.some((language) => language.toLowerCase() === 'id' || language.toLowerCase().startsWith('id-')))
    return 'id';
  return 'en';
}

export function readStoredLocale(): string | null {
  try {
    return window.localStorage.getItem(LOCALE_KEY);
  } catch {
    return null;
  }
}

export function storeLocale(locale: Locale): void {
  try {
    window.localStorage.setItem(LOCALE_KEY, locale);
  } catch {
    // storage blocked: the choice lasts for this page only
  }
}
