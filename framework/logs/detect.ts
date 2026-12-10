/**
 * The sensitive-data detectors of the log check (docs/logs.md). Pure functions over one line of text, so every rule is
 * tested without a container:
 *
 *  - `known`    exact values this run handed out or used (secrets, one-time codes, test cards, PINs, passwords);
 *  - `pan`      13-19 digit runs that pass Luhn and have a plausible issuer prefix, not already masked;
 *  - `secret`   Bearer tokens, JWTs, PEM private keys, `password=` and `"password":` with a value;
 *  - `patterns` the service's own, named.
 *
 * A hit never carries the value: it holds the span and its masked form. Masking follows M6 (docs/terminals.md): a card
 * number keeps its first 6 and last 4 digits, everything else becomes `<N bytes>`.
 */
import { luhnValid, maskPan } from '../terminal/cards.ts';
import { compileRegExp, type Detector, type SensitiveConfig } from './config.ts';

export type KnownKind = 'otp' | 'pan' | 'pin' | 'pin-block' | 'track' | 'password' | 'token' | 'secret' | 'custom';

/** A value this run handed out or used, with what it is (never the value) for the finding. */
export interface KnownValue {
  value: string;
  kind: KnownKind;
  /** Where it came from: `sms code`, `terminal edc1 card`, `postgres.POSTGRES_PASSWORD`, `user ops token`. */
  label: string;
}

/** Shorter values are not searched: they would match ordinary text. */
export const MIN_KNOWN_LENGTH = 4;

export interface Hit {
  detector: Detector;
  /** Which one: a pattern's name, `bearer`, `jwt`, `private-key`, `password`, a known value's label, `card number`. */
  name: string;
  start: number;
  end: number;
  /** The text this span becomes. */
  masked: string;
}

/** What a scan remembers from one line to the next: whether it is inside a PEM private key. */
export interface ScanState {
  pemLines: number;
}

export const newScanState = (): ScanState => ({ pemLines: 0 });

export interface Scanner {
  /** The hits of one line after overlaps are resolved and `allow` is applied, in order of position. */
  hits(text: string, state?: ScanState): Hit[];
  /** `text` with every hit replaced by its masked form: all detectors, whether or not the service disabled one. */
  mask(text: string, state?: ScanState): string;
  /** Known values that are not searched, with the reason (no value). */
  skipped: string[];
}

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
const size = (text: string): string => `<${bytes(text)} bytes>`;

// ---- known -------------------------------------------------------------------------------------------------------

interface Needle {
  text: string;
  kind: KnownKind;
  label: string;
  boundary: 'digits' | 'alnum' | 'none';
}

function boundaryOf(value: string): Needle['boundary'] {
  if (/^\d+$/.test(value)) return 'digits';
  return value.length < 8 ? 'alnum' : 'none';
}

/** The forms a log line may print a value in: as it is, URL-encoded, and as the inside of a JSON string. */
function variantsOf(value: string): string[] {
  const forms = new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]);
  return [...forms].filter((form) => form.length >= MIN_KNOWN_LENGTH);
}

export function needlesOf(known: readonly KnownValue[]): { needles: Needle[]; skipped: string[] } {
  const needles: Needle[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const entry of known) {
    if (typeof entry.value !== 'string' || entry.value.length < MIN_KNOWN_LENGTH) {
      skipped.push(`${entry.label} (shorter than ${MIN_KNOWN_LENGTH} characters)`);
      continue;
    }
    const boundary = boundaryOf(entry.value);
    for (const text of variantsOf(entry.value)) {
      const key = `${boundary}\0${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      needles.push({ text, kind: entry.kind, label: entry.label, boundary });
    }
  }
  // Longest first: a value that holds another is reported whole.
  needles.sort((a, b) => b.text.length - a.text.length);
  return { needles, skipped };
}

const isDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= '0' && ch <= '9';
const isAlnum = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9]/.test(ch);

function knownHits(text: string, needles: readonly Needle[]): Hit[] {
  const hits: Hit[] = [];
  for (const needle of needles) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(needle.text, from);
      if (at === -1) break;
      from = at + 1;
      const end = at + needle.text.length;
      const before = text[at - 1];
      const after = text[end];
      if (needle.boundary === 'digits' && (isDigit(before) || isDigit(after))) continue;
      if (needle.boundary === 'alnum' && (isAlnum(before) || isAlnum(after))) continue;
      hits.push({
        detector: 'known',
        name: needle.label,
        start: at,
        end,
        masked: needle.kind === 'pan' && /^\d{13,19}$/.test(needle.text) ? maskPan(needle.text) : size(needle.text),
      });
    }
  }
  return hits;
}

// ---- pan ---------------------------------------------------------------------------------------------------------

/** 2221-2720 (Mastercard 2-series), or a first digit 3 to 6: the issuer prefixes cards use. */
export function plausibleIin(digits: string): boolean {
  if (digits[0] === '2') {
    const prefix = Number(digits.slice(0, 4));
    return prefix >= 2221 && prefix <= 2720;
  }
  return digits[0] >= '3' && digits[0] <= '6';
}

/** How a card number is grouped when it is printed with separators: 4-4-4-4(-3), 4-6-5 (Amex), 4-6-4 (Diners). */
function groupedLikeACard(sizes: number[]): boolean {
  if (sizes.length === 1) return true;
  const last = sizes[sizes.length - 1];
  if (sizes.slice(0, -1).every((s) => s === 4) && last >= 1 && last <= 4) return true;
  return sizes.length === 3 && sizes[0] === 4 && sizes[1] === 6 && (sizes[2] === 5 || sizes[2] === 4);
}

function panHits(text: string): Hit[] {
  const hits: Hit[] = [];
  for (const chain of text.matchAll(/\d+(?:[ -]\d+)*/g)) {
    const base = chain.index;
    // The groups of digits of this chain with where they sit; every window of consecutive groups is a candidate.
    const groups: Array<{ digits: string; start: number; end: number; sep: string }> = [];
    const re = /\d+/g;
    let g: RegExpExecArray | null;
    while ((g = re.exec(chain[0])) !== null) {
      groups.push({
        digits: g[0],
        start: base + g.index,
        end: base + g.index + g[0].length,
        sep: chain[0][g.index + g[0].length] ?? '',
      });
    }
    if (groups.length > 12) continue;
    let covered = -1;
    for (let from = 0; from < groups.length; from++) {
      if (groups[from].start < covered) continue;
      // Longest window first, so a card number is reported whole.
      for (let to = groups.length - 1; to >= from; to--) {
        const window = groups.slice(from, to + 1);
        const digits = window.map((w) => w.digits).join('');
        if (digits.length < 13 || digits.length > 19) continue;
        const seps = new Set(window.slice(0, -1).map((w) => w.sep));
        if (seps.size > 1 || !groupedLikeACard(window.map((w) => w.digits.length))) continue;
        const start = window[0].start;
        const end = window[window.length - 1].end;
        if (!plausibleIin(digits) || !luhnValid(digits)) continue;
        // Part of a word (a hex id) or of a decimal number (a float): not a card number.
        if (/[A-Za-z]/.test(text[start - 1] ?? '') || /[A-Za-z]/.test(text[end] ?? '')) continue;
        if (/\d[.,]$/.test(text.slice(Math.max(0, start - 2), start))) continue;
        if (/^[.,]\d/.test(text.slice(end, end + 2))) continue;
        hits.push({ detector: 'pan', name: 'card number', start, end, masked: maskPan(digits) });
        covered = end;
        break;
      }
    }
  }
  return hits;
}

// ---- secret ------------------------------------------------------------------------------------------------------

const PLACEHOLDER_VALUE =
  /^(?:\*+|x+|-+|•+|<[^>]*>|\[[^\]]*\]|\$\{[^}]*\}|\{\{[^}]*\}\}|null|undefined|none|nil|true|false|redacted|masked)$/i;

function base64urlJson(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function secretHits(text: string, state: ScanState): Hit[] {
  const hits: Hit[] = [];
  const add = (name: string, start: number, end: number) =>
    hits.push({ detector: 'secret', name, start, end, masked: size(text.slice(start, end)) });

  // A PEM private key: the header line, its body lines and the footer. The body is what makes it a secret.
  const begin = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.exec(text);
  if (state.pemLines > 0 || begin) {
    const from = state.pemLines > 0 ? 0 : begin!.index;
    const footer = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/.exec(text.slice(from));
    if (footer) {
      add('private-key', from, from + footer.index + footer[0].length);
      state.pemLines = 0;
    } else {
      add('private-key', from, text.length);
      // A body that never ends is not followed for ever.
      state.pemLines = state.pemLines > 0 ? (state.pemLines >= 200 ? 0 : state.pemLines + 1) : 1;
    }
  }

  for (const m of text.matchAll(/\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/gi)) {
    const token = m[1];
    // A word that follows "Bearer" in prose has no digit; a token nearly always has one.
    if (/\d/.test(token) && !PLACEHOLDER_VALUE.test(token)) {
      const start = m.index + m[0].length - token.length;
      add('bearer', start, start + token.length);
    }
  }

  for (const m of text.matchAll(/\bey[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]*/g)) {
    const header = base64urlJson(m[0].split('.')[0]);
    if (header && typeof header === 'object' && !Array.isArray(header) && 'alg' in header)
      add('jwt', m.index, m.index + m[0].length);
  }

  const password =
    /(?<![A-Za-z0-9])(?:password|passwd|pwd)(?![A-Za-z0-9_])["']?\s*[:=]\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s,;&"'}]+))/gi;
  for (const m of text.matchAll(password)) {
    const value = m[1] ?? m[2] ?? m[3] ?? '';
    if (value === '' || PLACEHOLDER_VALUE.test(value) || /^(?:\$\{|\{\{|<|\[)/.test(value)) continue;
    // The value sits at the end of the match, before its closing quote when it had one.
    const quoted = m[1] !== undefined || m[2] !== undefined;
    const end = m.index + m[0].length - (quoted ? 1 : 0);
    add('password', end - value.length, end);
  }
  return hits;
}

// ---- patterns ----------------------------------------------------------------------------------------------------

function patternHits(text: string, patterns: ReadonlyArray<[string, RegExp]>): Hit[] {
  const hits: Hit[] = [];
  for (const [name, re] of patterns) {
    for (const m of text.matchAll(re)) {
      if (m[0] === '') continue;
      hits.push({ detector: 'patterns', name, start: m.index, end: m.index + m[0].length, masked: size(m[0]) });
    }
  }
  return hits;
}

// ---- the scanner -------------------------------------------------------------------------------------------------

const PRIORITY: Record<Detector, number> = { known: 0, pan: 1, secret: 2, patterns: 3 };

export function createScanner(sensitive: SensitiveConfig, known: readonly KnownValue[] = []): Scanner {
  const { needles, skipped } = needlesOf(known);
  const patterns = Object.entries(sensitive.patterns).map(
    ([name, source]) => [name, new RegExp(compileRegExp(source, `pattern ${name}`).source, 'g')] as [string, RegExp],
  );
  const allow = sensitive.allow.map((source) => compileRegExp(source, 'logs.sensitive.allow'));

  const hits = (text: string, state: ScanState = newScanState()): Hit[] => {
    const all = [
      ...knownHits(text, needles),
      ...panHits(text),
      ...secretHits(text, state),
      ...patternHits(text, patterns),
    ]
      // An allowed form is judged on its masked text: the value itself never reaches the setting.
      .filter((hit) => hit.detector === 'known' || !allow.some((re) => re.test(hit.masked)));
    all.sort((a, b) => PRIORITY[a.detector] - PRIORITY[b.detector] || a.start - b.start || b.end - a.end);
    const kept: Hit[] = [];
    for (const hit of all) if (!kept.some((k) => hit.start < k.end && k.start < hit.end)) kept.push(hit);
    return kept.sort((a, b) => a.start - b.start);
  };

  const mask = (text: string, state?: ScanState): string => {
    let out = '';
    let at = 0;
    for (const hit of hits(text, state)) {
      out += text.slice(at, hit.start) + hit.masked;
      at = hit.end;
    }
    return out + text.slice(at);
  };

  return { hits, mask, skipped };
}
