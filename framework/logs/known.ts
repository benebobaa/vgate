/**
 * The values a run handed out or used, which no log may print (the `known` detector, docs/logs.md):
 *
 *  - the environment's own secrets, written once when it starts (`secrets.json`): a dependency's password, key or token
 *    and the app's environment values with such a name;
 *  - what the helpers saw while the tests ran (`known/*.jsonl`): the one-time codes `sms` returned, the card numbers,
 *    track data, PINs and PIN blocks a terminal used, and what a test asked to watch with `logs.track()`;
 *  - the seeded users' passwords and tokens, read from service.yaml when the logs are judged.
 *
 * These files hold the values themselves: they sit next to the raw capture, are never pushed, and an error or a report
 * only ever names where a value came from, never the value.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServiceConfig } from '../config.ts';
import { project } from '../project.ts';
import { logsDirOf, readCapture } from './capture.ts';
import { MIN_KNOWN_LENGTH, type KnownKind, type KnownValue } from './detect.ts';

const knownDir = (dir: string): string => join(dir, 'known');
const secretsFile = (dir: string): string => join(dir, 'secrets.json');

/** The log directory of the run the tests belong to, when a capture is running for it; otherwise nothing is recorded. */
export function activeLogsDir(
  service: string | undefined = process.env.SERVICE,
  reportsDir: string = project.reportsDir,
): string | undefined {
  if (!service) return undefined;
  return readCapture(reportsDir, service) ? logsDirOf(reportsDir, service) : undefined;
}

const written = new Set<string>();

/**
 * Notes a value for the `known` detector: a helper calls it when it hands a test a secret. A no-op when no capture is
 * running (a unit test, a service without an environment). A value that cannot be written fails loudly: a check that
 * silently forgot a value would pass a leak.
 */
export function recordKnown(
  kind: KnownKind,
  value: string,
  label: string,
  where: { service?: string; reportsDir?: string } = {},
): void {
  if (typeof value !== 'string' || value.length < MIN_KNOWN_LENGTH) return;
  const dir = activeLogsDir(where.service, where.reportsDir);
  if (!dir) return;
  const key = `${dir}\0${kind}\0${value}`;
  if (written.has(key)) return;
  try {
    mkdirSync(knownDir(dir), { recursive: true });
    appendFileSync(join(knownDir(dir), `${process.pid}.jsonl`), `${JSON.stringify({ kind, value, label })}\n`, {
      mode: 0o600,
    });
  } catch (error) {
    throw new Error(`could not record a value for the log check (${(error as Error).message})`, { cause: error });
  }
  written.add(key);
}

/** A one-time code as the text returned it: the code itself, and each run of four or more digits inside it. */
export function recordCode(code: string, label: string): void {
  recordKnown('otp', code, label);
  for (const run of code.match(/\d{4,}/g) ?? []) if (run !== code) recordKnown('otp', run, label);
}

const KINDS: readonly KnownKind[] = [
  'otp',
  'pan',
  'pin',
  'pin-block',
  'track',
  'password',
  'token',
  'secret',
  'custom',
];

function parseKnownFile(file: string): KnownValue[] {
  const out: KnownValue[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as KnownValue;
      if (typeof entry.value === 'string' && (KINDS as readonly string[]).includes(entry.kind))
        out.push({ value: entry.value, kind: entry.kind, label: String(entry.label ?? entry.kind) });
    } catch {
      /* a half-written last line */
    }
  }
  return out;
}

/** Everything the helpers recorded for this run, every worker's file. */
export function recordedKnown(dir: string): KnownValue[] {
  const folder = knownDir(dir);
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .flatMap((name) => parseKnownFile(join(folder, name)));
}

// ---- the environment's secrets -----------------------------------------------------------------------------------

/** Names that say a value is a secret: stricter than a dependency's (`KEYCLOAK_URL` is not one). */
const APP_SECRET_NAME = /PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|_KEY$/i;

export interface EnvironmentSecrets {
  /** `source` is `<dependency>.<VARIABLE>` or `app.<VARIABLE>`; never the value. */
  values: Array<{ value: string; source: string }>;
  /** Secrets that are also an ordinary value of the environment (a user or database name): not searched. */
  ambiguous: string[];
}

/**
 * The environment's secrets and the ordinary values they could be mistaken for. A password that is also the database's
 * name would flag every line that names the database, so it is not searched and the verdict says so.
 */
export function environmentSecrets(
  dependencies: Array<{ name: string; kind: { environment?: (ctx: never) => Record<string, string> }; ctx: unknown }>,
  appEnv: Record<string, string>,
  secretName: RegExp = /PASSWORD|SECRET|TOKEN|KEY/i,
): EnvironmentSecrets {
  const secrets = new Map<string, string>();
  const plain = new Set<string>();
  const take = (source: string, value: string, isSecret: boolean) => {
    if (typeof value !== 'string' || value === '') return;
    if (isSecret) {
      if (!secrets.has(value)) secrets.set(value, source);
    } else plain.add(value);
  };
  for (const dep of dependencies) {
    for (const [name, value] of Object.entries(dep.kind.environment?.(dep.ctx as never) ?? {}))
      take(`${dep.name}.${name}`, value, secretName.test(name) && value.length >= MIN_KNOWN_LENGTH);
  }
  for (const [name, value] of Object.entries(appEnv))
    take(`app.${name}`, value, APP_SECRET_NAME.test(name) && value.length >= MIN_KNOWN_LENGTH);
  const values: EnvironmentSecrets['values'] = [];
  const ambiguous: string[] = [];
  for (const [value, source] of secrets) {
    if (plain.has(value))
      ambiguous.push(`${source} (the same text as an ordinary setting such as a user or database name)`);
    else values.push({ value, source });
  }
  return { values, ambiguous };
}

export function writeEnvironmentSecrets(dir: string, secrets: EnvironmentSecrets): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(secretsFile(dir), JSON.stringify(secrets), { mode: 0o600 });
}

export function readEnvironmentSecrets(dir: string): { known: KnownValue[]; skipped: string[] } {
  try {
    const stored = JSON.parse(readFileSync(secretsFile(dir), 'utf8')) as EnvironmentSecrets;
    return {
      known: stored.values.map((v) => ({ value: v.value, kind: 'secret' as const, label: v.source })),
      skipped: stored.ambiguous,
    };
  } catch {
    return { known: [], skipped: [] };
  }
}

/** The passwords and tokens of the seeded users of the environment the tests run in. */
export function seededUserSecrets(svc: Pick<ServiceConfig, 'env'>): KnownValue[] {
  const out: KnownValue[] = [];
  for (const [name, user] of Object.entries(svc.env.users ?? {})) {
    if (typeof user.password === 'string' && user.password !== '')
      out.push({ value: user.password, kind: 'password', label: `user ${name} password` });
    if (typeof user.token === 'string' && user.token !== '')
      out.push({ value: user.token, kind: 'token', label: `user ${name} token` });
  }
  return out;
}
