/**
 * The parts of the SQL Server helper that need no driver: URL parsing, and the exact-string form of every column
 * type. Split out of mssql.ts so the tedious runner (mssql-runner.ts) and mssql.ts do not import each other.
 */

export type Row = Record<string, unknown>;

export interface ParsedMsSqlUrl {
  server: string;
  port: number;
  userName: string;
  password: string;
  database: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
}

/**
 * Hosts whose certificate is not checked: the sealed environment's own SQL Server, which vgate publishes on the
 * loopback address with a self-signed certificate. Anywhere else the certificate is validated (an explicit
 * `?trustServerCertificate=true` in the URL still opts out, because the caller then said so).
 */
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

/** Parses `mssql://user:password@host:port/database` (or `sqlserver://...`) without leaking credentials on error. */
export function parseMsSqlUrl(url: string): ParsedMsSqlUrl {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('mssql: invalid connection URL');
  }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (scheme !== 'mssql' && scheme !== 'sqlserver')
    throw new Error(`mssql: expected mssql:// or sqlserver:// URL (got ${parsed.protocol})`);
  if (!parsed.hostname) throw new Error('mssql: URL must include a host');
  const port = parsed.port ? Number(parsed.port) : 1433;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('mssql: URL port must be 1-65535');
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!database) throw new Error('mssql: URL must include a database name in the path');
  const encryptParam = parsed.searchParams.get('encrypt');
  const trustParam = parsed.searchParams.get('trustServerCertificate');
  const encrypt = encryptParam === null ? true : encryptParam.toLowerCase() !== 'false';
  const trustServerCertificate =
    trustParam === null ? isLoopbackHost(parsed.hostname) : trustParam.toLowerCase() !== 'false';
  return {
    server: parsed.hostname,
    port,
    userName: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database,
    encrypt,
    trustServerCertificate,
  };
}

const pad = (n: number, width: number) => String(n).padStart(width, '0');

function formatUtcDate(d: Date): string {
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`;
}

/** `HH:MM:SS` plus `digits` fraction digits (the column's scale), using tedious' 100 ns remainder. */
function formatUtcTime(d: Date, digits: number): string {
  const base = `${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}`;
  if (digits <= 0) return base;
  const delta = (d as Date & { nanosecondsDelta?: number }).nanosecondsDelta ?? 0;
  const ticks = Math.round(delta * 1e7); // 100 ns ticks within the millisecond (0..9999)
  return `${base}.${`${pad(d.getUTCMilliseconds(), 3)}${pad(ticks, 4)}`.slice(0, digits).padEnd(digits, '0')}`;
}

export const asText = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean'
      ? String(value)
      : JSON.stringify(value);

/** Significant digits a float64 holds exactly (every decimal of up to 15 digits survives the round trip). */
const EXACT_DIGITS = 15;

/** `1.5e-7` as plain digits (`0.00000015`); a number with a positive exponent (1e21 and up) has no plain form here. */
function plainNumber(value: number): { negative: boolean; int: string; frac: string } | undefined {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/i.exec(String(value));
  if (!m) return undefined;
  const [, sign, intPart, fracPart = '', exponentText] = m;
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  if (exponent > 0) return undefined;
  const digits = intPart + fracPart;
  const point = intPart.length + exponent; // where the decimal point falls inside `digits`
  if (point <= 0) return { negative: sign === '-', int: '0', frac: '0'.repeat(-point) + digits };
  return { negative: sign === '-', int: digits.slice(0, point), frac: digits.slice(point) };
}

/**
 * A DECIMAL/MONEY column that tedious has already turned into a float64. The shortest text that reads back as the same
 * float64 is used (0.1 stays 0.1, never 0.100000000000000006), then padded to the column's scale. More than 15
 * significant digits in it (counted without the scale padding, so DECIMAL(38,18) holding 0.5 is fine), a value of 1e21
 * or more, or a text with an exponent cannot be told apart from a rounded value: those throw, naming the column.
 */
function exactDecimal(value: number, scale: number, column: string): string {
  const tooBig = () =>
    new Error(
      `mssql: column ${column} holds a DECIMAL/MONEY value the driver reads as a rounded float64 (more than ${EXACT_DIGITS} significant digits, or 1e21 or more); SELECT CAST(${column} AS VARCHAR(40)) AS ${column} to read it exactly`,
    );
  if (!Number.isFinite(value)) throw tooBig();
  const plain = plainNumber(value);
  if (!plain) throw tooBig();
  const significant = (plain.int + plain.frac).replace(/^0+/, '');
  if (significant.length > EXACT_DIGITS) throw tooBig();
  const frac = plain.frac.length >= scale ? plain.frac : plain.frac.padEnd(scale, '0');
  const isZero = significant === '' || /^0*$/.test(plain.int + plain.frac);
  return `${plain.negative && !isZero ? '-' : ''}${plain.int}${frac === '' ? '' : `.${frac}`}`;
}

/**
 * Normalizes a tedious column value so bigints, decimals, money and dates are exact strings with no TZ shift.
 * `column` names the column in an error; `dataLength` tells DATETIME (8) from SMALLDATETIME (4).
 */
export function normalizeMsSqlValue(
  value: unknown,
  typeName: string,
  scale?: number,
  column = 'value',
  dataLength?: number,
): unknown {
  if (value === null || value === undefined) return null;
  switch (typeName) {
    case 'BigInt':
    case 'IntN':
      return typeof value === 'bigint' ? value.toString() : value;
    case 'DecimalN':
    case 'NumericN':
    case 'Decimal':
    case 'Numeric':
      return typeof value === 'number' ? exactDecimal(value, scale ?? 0, column) : asText(value);
    case 'Money':
    case 'SmallMoney':
    case 'MoneyN':
      return typeof value === 'number' ? exactDecimal(value, 4, column) : asText(value);
    case 'Date':
      return value instanceof Date ? formatUtcDate(value) : asText(value);
    case 'Time':
      return value instanceof Date ? formatUtcTime(value, scale ?? 7) : asText(value);
    case 'SmallDateTime':
      return value instanceof Date ? `${formatUtcDate(value)} ${formatUtcTime(value, 0)}` : asText(value);
    case 'DateTime':
    case 'DateTimeN': {
      if (!(value instanceof Date)) return asText(value);
      return `${formatUtcDate(value)} ${formatUtcTime(value, dataLength === 4 ? 0 : 3)}`;
    }
    case 'DateTime2':
      return value instanceof Date ? `${formatUtcDate(value)} ${formatUtcTime(value, scale ?? 7)}` : asText(value);
    case 'DateTimeOffset':
      // tedious keeps the instant (UTC) and drops the stored offset.
      return value instanceof Date
        ? `${formatUtcDate(value)} ${formatUtcTime(value, scale ?? 7)} +00:00`
        : asText(value);
    default:
      return value;
  }
}

export interface MsSqlRunner {
  execute(sql: string, named: Record<string, unknown>, rollback: boolean): Promise<Row[]>;
  close(): Promise<void>;
}
