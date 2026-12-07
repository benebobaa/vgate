/**
 * ISO 8583 specification model and validation (docs/legacy.md, "ISO 8583").
 * Pure, erasable TypeScript with zero external dependencies so vgate's simulator can import it directly inside a
 * bare Node 24 container with no node_modules. YAML loading lives separately in spec-yaml.ts.
 */

export type Iso8583Version = 1987 | 1993 | 2003;

export type FrameSpec = { prefix: 2; encoding: 'binary' } | { prefix: 4; encoding: 'ascii' };

export interface MtiSpec {
  encoding: 'ascii';
}

export interface BitmapSpec {
  encoding: 'binary' | 'hex';
}

export type FieldType = 'n' | 'an' | 'ans' | 'b' | 'z';
export type VariableLength = 'LL' | 'LLL';
export type Sensitivity = 'pan' | 'secret';
export type FieldFormat = 'MMDDhhmmss' | 'YYMMDDhhmmss' | 'YYMMDD' | 'YYMM' | 'MMDD' | 'hhmmss';

export interface FieldSpec {
  name: string;
  type: FieldType;
  /** Maximum length (or exact length when fixed). For type `b`, length is in bytes (2 hex chars per byte). */
  length: number;
  variable?: VariableLength;
  sensitive?: Sensitivity;
  format?: FieldFormat;
}

export interface MessageSpec {
  name: string;
  required: number[];
  optional?: number[];
  answer?: string;
  responseCodes?: string[];
}

export interface Iso8583Spec {
  iso8583: Iso8583Version;
  frame: FrameSpec;
  mti: MtiSpec;
  bitmap: BitmapSpec;
  fields: Record<number, FieldSpec>;
  messages: Record<string, MessageSpec>;
  echo: number[];
}

export interface Iso8583Message {
  mti: string;
  fields: Record<number, string>;
}

const TOP_KEYS = new Set(['iso8583', 'frame', 'mti', 'bitmap', 'fields', 'messages', 'echo']);
const FRAME_KEYS = new Set(['prefix', 'encoding']);
const MTI_KEYS = new Set(['encoding']);
const BITMAP_KEYS = new Set(['encoding']);
const FIELD_KEYS = new Set(['name', 'type', 'length', 'variable', 'sensitive', 'format']);
const MESSAGE_KEYS = new Set(['name', 'required', 'optional', 'answer', 'responseCodes']);

const VALID_VERSIONS = new Set<number>([1987, 1993, 2003]);
const VALID_FIELD_TYPES = new Set<string>(['n', 'an', 'ans', 'b', 'z']);
const VALID_VARIABLES = new Set<string>(['LL', 'LLL']);
const VALID_SENSITIVITIES = new Set<string>(['pan', 'secret']);

export const VALID_FORMATS: Record<FieldFormat, number> = {
  MMDDhhmmss: 10,
  YYMMDDhhmmss: 12,
  YYMMDD: 6,
  YYMM: 4,
  MMDD: 4,
  hhmmss: 6,
};
const VALID_FORMAT_NAMES = Object.keys(VALID_FORMATS) as FieldFormat[];

export const FIELD_KEY_PATTERN = /^(?:[2-9]|[1-9]\d|1[01]\d|12[0-8])$/;
export const MTI_PATTERN = /^\d{4}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function unknownKeys(obj: Record<string, unknown>, allowed: Set<string>, where: string, errors: string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) errors.push(`${where}: unknown key "${key}"`);
  }
}

/** Validates a canonical field number (integer in 2..128). */
export function isFieldNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 2 && value <= 128;
}

function daysInMonth(month: number, year?: number): number {
  if (month === 2) {
    if (year === undefined) return 29; // Feb 29 allowed when the year is unknown
    return year % 4 === 0 ? 29 : 28; // YY represents 2000..2099
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function validateFormatValue(format: FieldFormat, value: string): string | undefined {
  let pos = 0;
  let year: number | undefined;
  let month: number | undefined;
  let day: number | undefined;
  let hour: number | undefined;
  let minute: number | undefined;
  let second: number | undefined;

  if (format.startsWith('YY')) {
    year = Number(value.slice(pos, pos + 2));
    pos += 2;
  }
  if (format.includes('MM')) {
    month = Number(value.slice(pos, pos + 2));
    pos += 2;
  }
  if (format.includes('DD')) {
    day = Number(value.slice(pos, pos + 2));
    pos += 2;
  }
  if (format.includes('hh')) {
    hour = Number(value.slice(pos, pos + 2));
    minute = Number(value.slice(pos + 2, pos + 4));
    second = Number(value.slice(pos + 4, pos + 6));
  }

  if (month !== undefined && (month < 1 || month > 12)) {
    return `invalid month ${String(month).padStart(2, '0')} for format ${format}`;
  }
  if (day !== undefined && month !== undefined) {
    const maxDay = daysInMonth(month, year);
    if (day < 1 || day > maxDay) {
      return `invalid day ${String(day).padStart(2, '0')} for month ${String(month).padStart(2, '0')} in format ${format}`;
    }
  }
  if (hour !== undefined && (hour < 0 || hour > 23)) {
    return `invalid hour ${String(hour).padStart(2, '0')} for format ${format}`;
  }
  if (minute !== undefined && (minute < 0 || minute > 59)) {
    return `invalid minute ${String(minute).padStart(2, '0')} for format ${format}`;
  }
  if (second !== undefined && (second < 0 || second > 59)) {
    return `invalid second ${String(second).padStart(2, '0')} for format ${format}`;
  }
  return undefined;
}

/** Validates whether a string matches a field's charset, length, and optional date/time format (strict; no padding unless opted in). */
export function validateFieldValue(
  fieldNum: number,
  field: FieldSpec,
  value: unknown,
  options?: { pad?: boolean },
): string | undefined {
  const label = `field ${fieldNum} (${field.name})`;
  if (typeof value !== 'string') return `${label}: value must be a string`;
  if (value.length === 0) return `${label}: value must not be empty`;

  switch (field.type) {
    case 'n':
      if (!/^[0-9]+$/.test(value)) return `${label}: must contain only ASCII digits (0-9)`;
      break;
    case 'an':
      if (!/^[A-Za-z0-9]+$/.test(value)) return `${label}: must contain only ASCII alphanumeric characters`;
      break;
    case 'ans':
      if (!/^[\x20-\x7E]+$/.test(value)) return `${label}: must contain only printable ASCII characters (0x20-0x7E)`;
      break;
    case 'z':
      if (!/^[0-9=D]+$/.test(value)) return `${label}: must contain only track-2 characters (0-9, =, D)`;
      break;
    case 'b':
      if (!/^[0-9A-F]+$/.test(value)) return `${label}: must contain only uppercase hex characters (0-9, A-F)`;
      if (value.length % 2 !== 0) return `${label}: hex length must be even (got ${value.length})`;
      break;
  }

  const measuredLength = field.type === 'b' ? value.length / 2 : value.length;
  const unit = field.type === 'b' ? 'bytes' : 'characters';

  if (field.variable !== undefined) {
    if (measuredLength > field.length) {
      return `${label}: length ${measuredLength} ${unit} exceeds maximum ${field.length}`;
    }
  } else if (measuredLength > field.length) {
    return `${label}: length ${measuredLength} ${unit} exceeds fixed length ${field.length}`;
  } else if (measuredLength < field.length) {
    if (!(field.type === 'n' && options?.pad === true)) {
      return `${label}: expected fixed length ${field.length} ${unit}, got ${measuredLength}`;
    }
  }

  if (field.format !== undefined) {
    const normalized =
      field.variable === undefined && field.type === 'n' && options?.pad === true
        ? value.padStart(field.length, '0')
        : value;
    const fmtErr = validateFormatValue(field.format, normalized);
    if (fmtErr) return `${label}: ${fmtErr}`;
  }

  return undefined;
}

/**
 * Validates a raw parsed ISO 8583 specification object (from YAML or JSON) and returns every error found.
 * Fail-closed: unknown keys, `frame: none`, unknown formats or format/type/length mismatches, undefined fields,
 * dangling answer MTIs, missing responseCodes when field 39 is carried, invalid field numbers or lengths are all reported.
 */
export function checkSpec(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ['specification must be an object'];

  unknownKeys(raw, TOP_KEYS, 'spec', errors);

  if (typeof raw.iso8583 !== 'number' || !VALID_VERSIONS.has(raw.iso8583)) {
    errors.push('spec.iso8583 must be 1987, 1993, or 2003');
  }

  // frame
  if (raw.frame === 'none') {
    errors.push('spec.frame: "none" is not supported (a message boundary is needed; use a length prefix)');
  } else if (isRecord(raw.frame)) {
    unknownKeys(raw.frame, FRAME_KEYS, 'spec.frame', errors);
    const { prefix, encoding } = raw.frame;
    const validBinary = prefix === 2 && encoding === 'binary';
    const validAscii = prefix === 4 && encoding === 'ascii';
    if (!validBinary && !validAscii) {
      errors.push('spec.frame must be { prefix: 2, encoding: "binary" } or { prefix: 4, encoding: "ascii" }');
    }
  } else {
    errors.push('spec.frame must be { prefix: 2, encoding: "binary" } or { prefix: 4, encoding: "ascii" }');
  }

  // mti
  if (!isRecord(raw.mti)) {
    errors.push('spec.mti must be an object');
  } else {
    unknownKeys(raw.mti, MTI_KEYS, 'spec.mti', errors);
    if (raw.mti.encoding !== 'ascii') errors.push('spec.mti.encoding must be "ascii"');
  }

  // bitmap
  if (!isRecord(raw.bitmap)) {
    errors.push('spec.bitmap must be an object');
  } else {
    unknownKeys(raw.bitmap, BITMAP_KEYS, 'spec.bitmap', errors);
    if (raw.bitmap.encoding !== 'binary' && raw.bitmap.encoding !== 'hex') {
      errors.push('spec.bitmap.encoding must be "binary" or "hex"');
    }
  }

  // fields
  const definedFields = new Map<number, FieldSpec>();
  if (!isRecord(raw.fields) || Object.keys(raw.fields).length === 0) {
    errors.push('spec.fields must be a non-empty object');
  } else {
    for (const [key, def] of Object.entries(raw.fields)) {
      if (!FIELD_KEY_PATTERN.test(key)) {
        errors.push(`spec.fields.${key}: field number must be an integer between 2 and 128`);
        continue;
      }
      const fieldNum = Number(key);
      const where = `spec.fields.${key}`;
      if (!isRecord(def)) {
        errors.push(`${where}: must be an object`);
        continue;
      }
      unknownKeys(def, FIELD_KEYS, where, errors);

      let valid = true;
      if (typeof def.name !== 'string' || def.name.trim() === '') {
        errors.push(`${where}.name must be a non-empty string`);
        valid = false;
      }
      if (typeof def.type !== 'string' || !VALID_FIELD_TYPES.has(def.type)) {
        errors.push(`${where}.type must be one of n, an, ans, b, z`);
        valid = false;
      }
      if (typeof def.length !== 'number' || !Number.isInteger(def.length) || def.length <= 0) {
        errors.push(`${where}.length must be a positive integer`);
        valid = false;
      }
      if (def.variable !== undefined) {
        if (typeof def.variable !== 'string' || !VALID_VARIABLES.has(def.variable)) {
          errors.push(`${where}.variable must be "LL" or "LLL"`);
          valid = false;
        } else if (typeof def.length === 'number' && Number.isInteger(def.length)) {
          const maxLen = def.variable === 'LL' ? 99 : 999;
          if (def.length > maxLen) {
            errors.push(`${where}.length (${def.length}) exceeds ${def.variable} maximum of ${maxLen}`);
            valid = false;
          }
        }
      }
      if (def.sensitive !== undefined) {
        if (typeof def.sensitive !== 'string' || !VALID_SENSITIVITIES.has(def.sensitive)) {
          errors.push(`${where}.sensitive must be "pan" or "secret"`);
          valid = false;
        }
      }
      if (def.format !== undefined) {
        if (typeof def.format !== 'string' || !Object.hasOwn(VALID_FORMATS, def.format)) {
          errors.push(`${where}.format must be one of ${VALID_FORMAT_NAMES.join(', ')}`);
          valid = false;
        } else {
          const expectedLen = VALID_FORMATS[def.format as FieldFormat];
          if (def.type !== 'n') {
            errors.push(`${where}.format "${def.format}" applies only to type "n" fields`);
            valid = false;
          }
          if (def.variable !== undefined) {
            errors.push(`${where}.format "${def.format}" applies only to fixed-length fields`);
            valid = false;
          }
          if (typeof def.length === 'number' && Number.isInteger(def.length) && def.length !== expectedLen) {
            errors.push(`${where}.length (${def.length}) must equal format "${def.format}" length (${expectedLen})`);
            valid = false;
          }
        }
      }

      if (valid) {
        definedFields.set(fieldNum, {
          name: def.name as string,
          type: def.type as FieldType,
          length: def.length as number,
          ...(def.variable !== undefined ? { variable: def.variable as VariableLength } : {}),
          ...(def.sensitive !== undefined ? { sensitive: def.sensitive as Sensitivity } : {}),
          ...(def.format !== undefined ? { format: def.format as FieldFormat } : {}),
        });
      }
    }
  }

  // messages
  const messageEntries = new Map<
    string,
    { required: number[]; optional: number[]; answer?: string; responseCodes?: string[] }
  >();
  if (!isRecord(raw.messages) || Object.keys(raw.messages).length === 0) {
    errors.push('spec.messages must be a non-empty object');
  } else {
    for (const [mti, def] of Object.entries(raw.messages)) {
      const where = `spec.messages.${mti}`;
      if (!MTI_PATTERN.test(mti)) {
        errors.push(`${where}: MTI must be 4 ASCII digits`);
      }
      if (!isRecord(def)) {
        errors.push(`${where}: must be an object`);
        continue;
      }
      unknownKeys(def, MESSAGE_KEYS, where, errors);
      if (typeof def.name !== 'string' || def.name.trim() === '') {
        errors.push(`${where}.name must be a non-empty string`);
      }

      const required: number[] = [];
      const requiredSet = new Set<number>();
      if (!Array.isArray(def.required)) {
        errors.push(`${where}.required must be an array of field numbers`);
      } else {
        for (const item of def.required) {
          if (!isFieldNumber(item)) {
            errors.push(`${where}.required: field ${String(item)} must be an integer between 2 and 128`);
          } else if (requiredSet.has(item)) {
            errors.push(`${where}.required: duplicate field ${item}`);
          } else {
            requiredSet.add(item);
            required.push(item);
            if (!definedFields.has(item)) {
              errors.push(`${where}.required: field ${item} is not defined in spec.fields`);
            }
          }
        }
      }

      const optional: number[] = [];
      const optionalSet = new Set<number>();
      if (def.optional !== undefined) {
        if (!Array.isArray(def.optional)) {
          errors.push(`${where}.optional must be an array of field numbers`);
        } else {
          for (const item of def.optional) {
            if (!isFieldNumber(item)) {
              errors.push(`${where}.optional: field ${String(item)} must be an integer between 2 and 128`);
            } else if (optionalSet.has(item)) {
              errors.push(`${where}.optional: duplicate field ${item}`);
            } else if (requiredSet.has(item)) {
              errors.push(`${where}.optional: field ${item} is already in required`);
            } else {
              optionalSet.add(item);
              optional.push(item);
              if (!definedFields.has(item)) {
                errors.push(`${where}.optional: field ${item} is not defined in spec.fields`);
              }
            }
          }
        }
      }

      let answer: string | undefined;
      if (def.answer !== undefined) {
        if (typeof def.answer !== 'string' || !MTI_PATTERN.test(def.answer)) {
          errors.push(`${where}.answer must be a 4-digit MTI string`);
        } else {
          answer = def.answer;
        }
      }

      let responseCodes: string[] | undefined;
      if (def.responseCodes !== undefined) {
        if (!Array.isArray(def.responseCodes) || def.responseCodes.length === 0) {
          errors.push(`${where}.responseCodes must be a non-empty array of strings`);
        } else {
          const seen = new Set<string>();
          responseCodes = [];
          const field39 = definedFields.get(39);
          for (const code of def.responseCodes) {
            if (typeof code !== 'string' || code === '') {
              errors.push(`${where}.responseCodes: every code must be a non-empty string`);
            } else if (seen.has(code)) {
              errors.push(`${where}.responseCodes: duplicate response code "${code}"`);
            } else {
              seen.add(code);
              responseCodes.push(code);
              if (field39) {
                const err = validateFieldValue(39, field39, code);
                if (err) errors.push(`${where}.responseCodes: "${code}" is invalid for ${err}`);
              }
            }
          }
        }
      }

      messageEntries.set(mti, { required, optional, answer, responseCodes });
    }

    // Cross-message checks: answer targets exist, and answer MTIs carrying field 39 must declare responseCodes.
    const answerMtis = new Set<string>();
    for (const [mti, entry] of messageEntries) {
      if (entry.answer !== undefined) {
        if (entry.answer === mti) {
          errors.push(`spec.messages.${mti}.answer cannot point to itself`);
        } else if (!messageEntries.has(entry.answer)) {
          errors.push(`spec.messages.${mti}.answer: MTI "${entry.answer}" is not defined in spec.messages`);
        } else {
          answerMtis.add(entry.answer);
        }
      }
    }
    for (const answerMti of answerMtis) {
      const entry = messageEntries.get(answerMti);
      if (!entry) continue;
      const carries39 = entry.required.includes(39) || entry.optional.includes(39);
      if (carries39 && (!entry.responseCodes || entry.responseCodes.length === 0)) {
        errors.push(`spec.messages.${answerMti}: answer MTI carries field 39 and must declare responseCodes`);
      }
    }
  }

  // echo
  if (raw.echo !== undefined) {
    if (!Array.isArray(raw.echo)) {
      errors.push('spec.echo must be an array of field numbers');
    } else {
      const seen = new Set<number>();
      for (const item of raw.echo) {
        if (!isFieldNumber(item)) {
          errors.push(`spec.echo: field ${String(item)} must be an integer between 2 and 128`);
        } else if (seen.has(item)) {
          errors.push(`spec.echo: duplicate field ${item}`);
        } else {
          seen.add(item);
          if (!definedFields.has(item)) {
            errors.push(`spec.echo: field ${item} is not defined in spec.fields`);
          }
        }
      }
    }
  }

  return errors;
}

/** Validates `raw` with `checkSpec` and returns a normalized `Iso8583Spec`, or throws with all errors. */
export function parseSpec(raw: unknown, source = 'spec'): Iso8583Spec {
  const errors = checkSpec(raw);
  if (errors.length > 0) {
    throw new Error(`Invalid ISO 8583 specification (${source}):\n  ${errors.join('\n  ')}`);
  }
  const obj = raw as Record<string, unknown>;
  const rawFields = obj.fields as Record<string, Record<string, unknown>>;
  const fields: Record<number, FieldSpec> = {};
  for (const [key, def] of Object.entries(rawFields)) {
    fields[Number(key)] = {
      name: def.name as string,
      type: def.type as FieldType,
      length: def.length as number,
      ...(def.variable !== undefined ? { variable: def.variable as VariableLength } : {}),
      ...(def.sensitive !== undefined ? { sensitive: def.sensitive as Sensitivity } : {}),
      ...(def.format !== undefined ? { format: def.format as FieldFormat } : {}),
    };
  }
  const rawMessages = obj.messages as Record<string, Record<string, unknown>>;
  const messages: Record<string, MessageSpec> = {};
  for (const [mti, def] of Object.entries(rawMessages)) {
    messages[mti] = {
      name: def.name as string,
      required: [...(def.required as number[])],
      ...(def.optional !== undefined ? { optional: [...(def.optional as number[])] } : {}),
      ...(def.answer !== undefined ? { answer: def.answer as string } : {}),
      ...(def.responseCodes !== undefined ? { responseCodes: [...(def.responseCodes as string[])] } : {}),
    };
  }
  return {
    iso8583: obj.iso8583 as Iso8583Version,
    frame: { ...(obj.frame as FrameSpec) },
    mti: { encoding: 'ascii' },
    bitmap: { encoding: (obj.bitmap as { encoding: 'binary' | 'hex' }).encoding },
    fields,
    messages,
    echo: obj.echo !== undefined ? [...(obj.echo as number[])] : [],
  };
}
