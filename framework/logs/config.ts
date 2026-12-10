/**
 * The `logs:` block of a service.yaml (docs/logs.md): what the service may write to its logs and the shape its lines
 * must have. Pure parsing, so the rules are tested without a container. Unknown keys are refused, as everywhere.
 *
 *   logs:
 *     format: json                 # json | text; json: every line must parse as one JSON object
 *     required: [timestamp, level, message, traceId]   # json only: fields every line must have
 *     levels: [debug, info, warn, error]               # json only: allowed values of the level field
 *     levelField: level            # default level
 *     eventField: event            # default event: what `logs.expect({ event })` compares
 *     traceField: traceId          # default traceId: which field carries the test's trace id
 *     startup: strict              # strict | lenient: lines before the app was ready (default strict)
 *     sensitive:
 *       disable: []                # known | pan | secret | patterns
 *       patterns: { nik: '\b[1-9]\d{15}\b' }
 *       allow: []                  # RegExp sources; a hit whose MASKED form matches is not a finding
 *
 * A service that declares no `logs:` still has every captured line checked for sensitive data: `declared` is false and
 * everything else is the default.
 */

export const DETECTORS = ['known', 'pan', 'secret', 'patterns'] as const;
export type Detector = (typeof DETECTORS)[number];

export interface SensitiveConfig {
  /** Detectors the service turned off: a loosening, which the guard sends to a person. */
  disable: Detector[];
  /** The service's own patterns, by name (RegExp sources, validated here). */
  patterns: Record<string, string>;
  /** RegExp sources a hit's masked form is tested against; a match is not a finding. Never applies to `known`. */
  allow: string[];
}

export interface LogsConfig {
  /** True when the service.yaml has a `logs:` block. */
  declared: boolean;
  /** The line contract: absent when the block declares none (only the sensitive-data checks apply). */
  format?: 'json' | 'text';
  required: string[];
  levels?: string[];
  levelField: string;
  eventField: string;
  traceField: string;
  startup: 'strict' | 'lenient';
  sensitive: SensitiveConfig;
}

export const DEFAULT_LOGS: LogsConfig = {
  declared: false,
  required: [],
  levelField: 'level',
  eventField: 'event',
  traceField: 'traceId',
  startup: 'strict',
  sensitive: { disable: [], patterns: {}, allow: [] },
};

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);

const KEYS = [
  'format',
  'required',
  'levels',
  'levelField',
  'eventField',
  'traceField',
  'startup',
  'sensitive',
] as const;
const SENSITIVE_KEYS = ['disable', 'patterns', 'allow'] as const;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const PATTERN_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

function noUnknown(raw: Raw, allowed: readonly string[], at: string): void {
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (unknown.length > 0)
    throw new Error(`${at}: unknown key(s) ${unknown.join(', ')} (allowed: ${allowed.join(', ')})`);
}

function names(value: unknown, at: string, what: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== 'string' || v === ''))
    throw new Error(`${at} must be a non-empty list of ${what}`);
  const list = value as string[];
  const dup = list.find((v, i) => list.indexOf(v) !== i);
  if (dup !== undefined) throw new Error(`${at}: "${dup}" is listed twice`);
  return list;
}

function field(value: unknown, at: string, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !FIELD_NAME.test(value))
    throw new Error(`${at} must be a field name (letters, digits, _ . -), got ${JSON.stringify(value)}`);
  return value;
}

/** A RegExp from its source, or the reason it is not one. No flags: the scanner adds its own. */
export function compileRegExp(source: string, at: string): RegExp {
  let pattern: RegExp;
  try {
    pattern = new RegExp(source);
  } catch (error) {
    throw new Error(`${at} is not a valid regular expression: ${(error as Error).message}`, { cause: error });
  }
  if (pattern.test(''))
    throw new Error(`${at} matches an empty text, so it would match every line: anchor it to what it is looking for`);
  return pattern;
}

/** Parses `logs:`; the default (nothing declared) when it is absent. Throws on anything it would have to guess. */
export function parseLogs(raw: unknown, where = 'service.yaml logs'): LogsConfig {
  if (raw === undefined || raw === null) return { ...DEFAULT_LOGS, sensitive: { ...DEFAULT_LOGS.sensitive } };
  if (!isRecord(raw)) throw new Error(`${where} must be a mapping (logs: { format, required, sensitive })`);
  noUnknown(raw, KEYS, where);

  let format: LogsConfig['format'];
  if (raw.format !== undefined) {
    if (raw.format !== 'json' && raw.format !== 'text')
      throw new Error(`${where}.format must be json or text, got ${JSON.stringify(raw.format)}`);
    format = raw.format;
  }
  const required = raw.required === undefined ? [] : names(raw.required, `${where}.required`, 'field names');
  for (const name of required) field(name, `${where}.required`, name);
  const levels = raw.levels === undefined ? undefined : names(raw.levels, `${where}.levels`, 'level names');
  if ((required.length > 0 || levels !== undefined) && format !== 'json')
    throw new Error(`${where}: required and levels need format: json (a text line has no fields)`);

  if (raw.startup !== undefined && raw.startup !== 'strict' && raw.startup !== 'lenient')
    throw new Error(`${where}.startup must be strict or lenient, got ${JSON.stringify(raw.startup)}`);

  const sensitiveRaw = raw.sensitive === undefined ? {} : raw.sensitive;
  if (!isRecord(sensitiveRaw)) throw new Error(`${where}.sensitive must be a mapping ({ disable, patterns, allow })`);
  const at = `${where}.sensitive`;
  noUnknown(sensitiveRaw, SENSITIVE_KEYS, at);

  let disable: Detector[] = [];
  if (sensitiveRaw.disable !== undefined) {
    if (!Array.isArray(sensitiveRaw.disable)) throw new Error(`${at}.disable must be a list of detectors`);
    for (const name of sensitiveRaw.disable)
      if (!(DETECTORS as readonly unknown[]).includes(name))
        throw new Error(`${at}.disable: "${String(name)}" is not a detector (${DETECTORS.join(', ')})`);
    disable = [...new Set(sensitiveRaw.disable as Detector[])];
  }
  const patterns: Record<string, string> = {};
  if (sensitiveRaw.patterns !== undefined) {
    if (!isRecord(sensitiveRaw.patterns)) throw new Error(`${at}.patterns must be a map of name -> RegExp source`);
    for (const [name, source] of Object.entries(sensitiveRaw.patterns)) {
      if (!PATTERN_NAME.test(name))
        throw new Error(
          `${at}.patterns.${name}: a name is a letter, then letters, digits, _ or - (32 characters at most)`,
        );
      if (typeof source !== 'string' || source === '')
        throw new Error(`${at}.patterns.${name} must be a RegExp source (a string)`);
      compileRegExp(source, `${at}.patterns.${name}`);
      patterns[name] = source;
    }
  }
  let allow: string[] = [];
  if (sensitiveRaw.allow !== undefined) {
    if (!Array.isArray(sensitiveRaw.allow) || sensitiveRaw.allow.some((a) => typeof a !== 'string' || a === ''))
      throw new Error(`${at}.allow must be a list of RegExp sources`);
    allow = [...new Set(sensitiveRaw.allow as string[])];
    allow.forEach((source, index) => compileRegExp(source, `${at}.allow[${index}]`));
  }

  return {
    declared: true,
    ...(format === undefined ? {} : { format }),
    required,
    ...(levels === undefined ? {} : { levels }),
    levelField: field(raw.levelField, `${where}.levelField`, 'level'),
    eventField: field(raw.eventField, `${where}.eventField`, 'event'),
    traceField: field(raw.traceField, `${where}.traceField`, 'traceId'),
    startup: raw.startup ?? 'strict',
    sensitive: { disable, patterns, allow },
  };
}
