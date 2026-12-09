/**
 * Guard rule `terminal-contract-changed` (docs/terminals.md, docs/guard.md): the `spec` of every terminal in
 * `environments.<env>.terminals` is the service's own inbound ISO 8583 contract, and it decides which requests the
 * terminal may send and which answers the service may give. An agent that may edit it can make its own change pass, so
 * a change to it goes to a person.
 *
 * Why this is the provider-contract rule's kind and not `contract-breaking`'s: an OpenAPI contract is judged by
 * direction (a new optional field is additive, a removed response is breaking) because consumers only break one way.
 * A terminal specification has no safe direction. Adding a response code, an optional field or a message makes an
 * answer legal that was not, which is exactly how a stub's provider contract is loosened (cli/provider-contracts.ts).
 * So any change counts, compared as bytes with line endings normalised.
 *
 * Needs a human:
 * - a terminal's `spec` file is changed, removed, or unreadable at head;
 * - a terminal now points at a different `spec` path (even to a byte-identical file), or a new terminal points at a
 *   file that was not already a terminal specification at base;
 * - a terminal entry is removed (a terminal that is no longer played is a scenario nobody runs);
 * - a terminal's `type`, `terminalId` or `target` changes;
 * - a `spec` that cannot be resolved inside the service directory (absolute, a URL, or leaving it), or a service.yaml
 *   that no longer parses while base had terminals.
 *
 * Info: a new terminal on an already guarded specification, and a change to `merchantId`, `timeoutMs`,
 * `reversalRetries`, `currency`, `utcOffsetMinutes` or `startStan`.
 *
 * Pure over base/head text and file readers, like the other rules in `cli/guard.ts`.
 */
import { posix } from 'node:path';
import { parse } from 'yaml';
import type { RuleOutcome } from './guard.ts';

const RULE = 'terminal-contract-changed' as const;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const GUARDED_KEYS = ['type', 'terminalId', 'target'] as const;
const INFO_KEYS = ['merchantId', 'timeoutMs', 'reversalRetries', 'currency', 'utcOffsetMinutes', 'startStan'] as const;

type Raw = Record<string, unknown>;
const isObject = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);

export interface TerminalContractsInput {
  /** Project-relative directory of the service (`services/atm`). */
  serviceDir: string;
  baseServiceYaml: string | undefined;
  headServiceYaml: string | undefined;
  readBase: (projectRelativePath: string) => string | undefined;
  readHead: (projectRelativePath: string) => string | undefined;
}

interface Entry {
  key: string;
  env: string;
  name: string;
  /** Project-relative spec path, or undefined when it cannot be resolved inside the service directory. */
  spec: string | undefined;
  rawSpec: string;
  fields: Raw;
}

interface Collected {
  entries: Map<string, Entry>;
  parseError?: string;
}

const lf = (text: string) => text.replace(/\r\n/g, '\n');

function resolveInside(serviceDir: string, raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.startsWith('/') || URL_SCHEME.test(trimmed)) return undefined;
  const joined = posix.normalize(`${serviceDir}/${trimmed.replace(/\\/g, '/')}`);
  const rel = posix.relative(serviceDir, joined);
  return rel === '' || rel.startsWith('..') || posix.isAbsolute(rel) ? undefined : joined;
}

function collect(serviceDir: string, text: string | undefined): Collected {
  const entries = new Map<string, Entry>();
  if (text === undefined) return { entries };
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error) {
    return { entries, parseError: (error as Error).message.split('\n')[0] };
  }
  const environments = isObject(doc) && isObject(doc.environments) ? doc.environments : {};
  for (const [env, body] of Object.entries(environments)) {
    const terminals = isObject(body) && isObject(body.terminals) ? body.terminals : {};
    for (const [name, value] of Object.entries(terminals)) {
      const fields = isObject(value) ? value : {};
      const rawSpec = typeof fields.spec === 'string' ? fields.spec : '';
      const key = `${env}.${name}`;
      entries.set(key, { key, env, name, spec: resolveInside(serviceDir, rawSpec), rawSpec, fields });
    }
  }
  return { entries };
}

const shown = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

export function terminalContractsRule(input: TerminalContractsInput): RuleOutcome {
  const result: RuleOutcome = { findings: [], info: [] };
  const serviceFile = `${input.serviceDir}/service.yaml`;
  const find = (file: string, detail: string) => result.findings.push({ rule: RULE, file, detail });
  const note = (file: string, detail: string) => result.info.push({ rule: RULE, file, detail });

  const base = collect(input.serviceDir, input.baseServiceYaml);
  const head = collect(input.serviceDir, input.headServiceYaml);
  if (base.entries.size === 0 && head.entries.size === 0 && !head.parseError) return result;

  if (head.parseError) {
    if (base.entries.size > 0 || input.baseServiceYaml === undefined)
      find(serviceFile, `service.yaml does not parse at head (${head.parseError}); its terminals cannot be compared`);
    return result;
  }
  if (base.parseError && head.entries.size > 0) {
    find(
      serviceFile,
      `service.yaml did not parse at base (${base.parseError}); the terminals at head cannot be compared`,
    );
    return result;
  }

  const baseSpecs = new Set([...base.entries.values()].flatMap((e) => (e.spec ? [e.spec] : [])));

  for (const entry of [...head.entries.values(), ...base.entries.values()]) {
    if (entry.spec === undefined)
      find(
        serviceFile,
        `terminal ${entry.key}: spec ${JSON.stringify(entry.rawSpec)} is not a file inside the service directory`,
      );
  }

  for (const [key, was] of base.entries) {
    const now = head.entries.get(key);
    if (!now) {
      find(serviceFile, `terminal ${key} removed from service.yaml: its transactions are no longer played`);
      continue;
    }
    for (const field of GUARDED_KEYS)
      if (shown(was.fields[field]) !== shown(now.fields[field]))
        find(
          serviceFile,
          `terminal ${key}: ${field} changed from ${shown(was.fields[field])} to ${shown(now.fields[field])}`,
        );
    for (const field of INFO_KEYS)
      if (shown(was.fields[field]) !== shown(now.fields[field]))
        note(
          serviceFile,
          `terminal ${key}: ${field} changed from ${shown(was.fields[field])} to ${shown(now.fields[field])}`,
        );
    if (was.spec !== now.spec && now.spec !== undefined)
      find(
        now.spec,
        `terminal ${key} now points at ${now.spec} (was ${was.spec ?? JSON.stringify(was.rawSpec)}): a new specification decides what the service may answer`,
      );
  }

  for (const [key, now] of head.entries) {
    if (base.entries.has(key) || now.spec === undefined) continue;
    if (baseSpecs.has(now.spec))
      note(serviceFile, `terminal ${key} added on the already guarded specification ${now.spec}`);
    else find(now.spec, `terminal ${key} added with a specification that was not a terminal specification at base`);
  }

  // The files: every specification named at base or head, compared as bytes.
  const files = new Set<string>([...baseSpecs, ...[...head.entries.values()].flatMap((e) => (e.spec ? [e.spec] : []))]);
  const alreadyFlagged = (file: string, detail: RegExp) =>
    result.findings.some((f) => f.file === file && detail.test(f.detail));
  for (const file of [...files].sort()) {
    const before = input.readBase(file);
    const after = input.readHead(file);
    const users = [...head.entries.values()].filter((e) => e.spec === file).map((e) => e.key);
    const who = (
      users.length > 0 ? users : [...base.entries.values()].filter((e) => e.spec === file).map((e) => e.key)
    ).join(', ');
    if (after === undefined) {
      if (headUses(head, file)) find(file, `terminal specification of ${who} is missing or unreadable at head`);
      else if (before !== undefined) find(file, `terminal specification of ${who} was deleted`);
      continue;
    }
    if (before === undefined) {
      if (baseSpecs.has(file)) find(file, `terminal specification of ${who} was unreadable at base and is now present`);
      else if (!alreadyFlagged(file, /added with a specification/))
        find(file, `terminal specification of ${who} is a new file`);
      continue;
    }
    if (lf(before) !== lf(after)) {
      const a = lf(before).split('\n');
      const b = lf(after).split('\n');
      const added = b.filter((line) => !a.includes(line)).length;
      const removed = a.filter((line) => !b.includes(line)).length;
      find(
        file,
        `terminal specification of ${who} changed (+${added}/-${removed} lines): a specification decides what the service may answer`,
      );
    }
  }
  return result;
}

const headUses = (head: Collected, file: string): boolean => [...head.entries.values()].some((e) => e.spec === file);

/** Project-relative terminal specification files named by a service.yaml (every environment), for callers that watch them. */
export function terminalSpecFiles(serviceDir: string, serviceYaml: string | undefined): string[] {
  return [
    ...new Set([...collect(serviceDir, serviceYaml).entries.values()].flatMap((e) => (e.spec ? [e.spec] : []))),
  ].sort();
}
