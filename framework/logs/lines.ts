/**
 * One captured line (docs/logs.md): the raw text the capture wrote, its time when the capture stamped it, its JSON when
 * it is one object, and the trace id it carries. Pure parsing.
 */
import { randomBytes } from 'node:crypto';

export interface LogLine {
  /** 1-based line number in the raw capture. */
  n: number;
  /** When the capture stamped it (Docker's `--timestamps`), as epoch milliseconds; absent for a host app's output. */
  at?: number;
  /** The line without the stamp: what the app wrote. */
  text: string;
  /** The parsed object when `text` is one JSON object; `null` when it is anything else. */
  json: Record<string, unknown> | null;
}

const STAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) /;

/** Docker prints `2026-12-11T10:00:00.123456789Z <what the app wrote>` with `--timestamps`. */
export function parseLine(raw: string, n: number, stamped: boolean): LogLine {
  let text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  let at: number | undefined;
  if (stamped) {
    const m = STAMP.exec(text);
    if (m) {
      const time = Date.parse(m[1]);
      if (!Number.isNaN(time)) {
        at = time;
        text = text.slice(m[0].length);
      }
    }
  }
  return { n, ...(at === undefined ? {} : { at }), text, json: jsonObject(text) };
}

export function jsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The value at a dotted path of a parsed line (`error.code`); a literal key with a dot wins. */
export function valueAt(object: Record<string, unknown>, path: string): unknown {
  if (path in object) return object[path];
  let value: unknown = object;
  for (const step of path.split('.')) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    value = (value as Record<string, unknown>)[step];
  }
  return value;
}

const TRACE = /[0-9a-f]{32}/gi;

/**
 * The trace ids a line carries: for a JSON line the one in `traceField` (a bare id or a whole `traceparent`); for any
 * other line every 32-hex token in it.
 */
export function traceIdsOf(line: LogLine, traceField: string): string[] {
  if (line.json) {
    const value = valueAt(line.json, traceField);
    const found = typeof value === 'string' ? (value.match(TRACE) ?? []) : [];
    return found.map((id) => id.toLowerCase());
  }
  return (line.text.match(TRACE) ?? []).map((id) => id.toLowerCase());
}

// ---- the trace the tests send ------------------------------------------------------------------------------------

/** A W3C trace id: 32 lower-case hex digits that are not all zero. */
export const newTraceId = (): string => {
  for (;;) {
    const id = randomBytes(16).toString('hex');
    if (!/^0+$/.test(id)) return id;
  }
};

/** `traceparent` (W3C Trace Context level 1): version 00, the trace id, a fresh span id, sampled. */
export function traceparentOf(traceId: string): string {
  let span = randomBytes(8).toString('hex');
  if (/^0+$/.test(span)) span = '0000000000000001';
  return `00-${traceId}-${span}-01`;
}
