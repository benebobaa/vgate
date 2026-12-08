/**
 * LDAP directory helper (`ldapts`, MIT, pure JS) for asserting users, groups, attributes, and credentials.
 *
 * Filters are built exclusively from structured filter specifications with RFC 4515 escaping — raw string-concatenated
 * LDAP filters are refused. Credentials live in `#private` fields and are masked from every error message.
 * Reads (`search`, `expectEntry`, `expectNone`) are unguarded; writes (`add`, `modify`, `delete`) and `canBind` (a bind
 * can lock an account under ppolicy or stamp its last-bind time) go through `guardDependency`.
 */
import { inspect } from 'node:util';
import {
  AndFilter,
  Attribute,
  Change,
  Client,
  EqualityFilter,
  InvalidCredentialsError,
  NoSuchObjectError,
  NotFilter,
  OrFilter,
  PresenceFilter,
  SubstringFilter,
  UnwillingToPerformError,
  type Entry,
  type Filter,
} from 'ldapts';
import type { DependencyGuard } from '../http/write-guard.ts';

export interface DirectoryConfig {
  url: string;
  baseDn: string;
  bindDn: string;
  bindPassword: string;
}

export interface DirectoryEntry {
  dn: string;
  attributes: Record<string, string | string[] | Buffer | Buffer[]>;
}

export interface DirectoryChange {
  operation: 'add' | 'delete' | 'replace';
  attribute: string;
  values: string | string[] | Buffer | Buffer[];
}

export interface DirectoryExpectOptions {
  base?: string;
  attributes?: string[];
  timeoutMs?: number;
  pollMs?: number;
}

export interface DirectoryExpectNoneOptions {
  base?: string;
  waitMs?: number;
  pollMs?: number;
}

export type FilterNode =
  | { kind: 'eq'; attribute: string; value: string }
  | { kind: 'present'; attribute: string }
  | { kind: 'substring'; attribute: string; initial?: string; any?: string[]; final?: string }
  | { kind: 'and'; filters: FilterNode[] }
  | { kind: 'or'; filters: FilterNode[] }
  | { kind: 'not'; filter: FilterNode };

/** Either a structured `FilterNode` (via `eq`, `and`, `or`, `not`, `present`, `startsWith`, `endsWith`, `contains`) or a non-empty equality map `{ uid: 'ada' }`. */
export type DirectoryFilter = FilterNode | Record<string, string>;

const ATTR_NAME = /^(?:[A-Za-z][A-Za-z0-9;-]*|\d+(?:\.\d+)+)$/;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function assertAttr(attribute: string): void {
  if (typeof attribute !== 'string' || !ATTR_NAME.test(attribute)) {
    throw new Error(`Invalid LDAP attribute name: ${JSON.stringify(attribute)}`);
  }
}

/** Escapes a single assertion value per RFC 4515 section 3 (`\`, `*`, `(`, `)`, NUL). */
export function escapeFilterValue(value: string): string {
  let out = '';
  for (const ch of value) {
    if (ch === '\\') out += '\\5c';
    else if (ch === '*') out += '\\2a';
    else if (ch === '(') out += '\\28';
    else if (ch === ')') out += '\\29';
    else if (ch === '\0') out += '\\00';
    else out += ch;
  }
  return out;
}

/** A filter value must be a non-empty string: `(uid=)` and an undefined value would silently match nothing useful. */
function assertValue(where: string, attribute: string, value: unknown): void {
  if (typeof value !== 'string' || value === '')
    throw new Error(
      `${where}(${attribute}): the value must be a non-empty string (got ${value === '' ? 'an empty string' : typeof value})`,
    );
}

/** Validates a node, however it was made (a helper, or an object literal), including every child. */
function checkNode(node: FilterNode): FilterNode {
  switch (node.kind) {
    case 'eq':
      assertAttr(node.attribute);
      assertValue('eq', node.attribute, node.value);
      break;
    case 'present':
      assertAttr(node.attribute);
      break;
    case 'substring': {
      assertAttr(node.attribute);
      const parts = [node.initial, ...(node.any ?? []), node.final].filter((part) => part !== undefined);
      if (node.any !== undefined && !Array.isArray(node.any))
        throw new Error(`substring(${node.attribute}): any must be an array of strings`);
      if (parts.length === 0)
        throw new Error(
          `substring(${node.attribute}): needs at least one of initial, any or final (an empty substring filter)`,
        );
      for (const part of parts) assertValue('substring', node.attribute, part);
      break;
    }
    case 'and':
    case 'or':
      if (!Array.isArray(node.filters) || node.filters.length === 0)
        throw new Error(`${node.kind}() requires at least one filter`);
      for (const child of node.filters) checkNode(child);
      break;
    case 'not':
      checkNode(node.filter);
      break;
  }
  return node;
}

export const eq = (attribute: string, value: string): FilterNode => checkNode({ kind: 'eq', attribute, value });

export const present = (attribute: string): FilterNode => checkNode({ kind: 'present', attribute });

export const startsWith = (attribute: string, value: string): FilterNode =>
  checkNode({ kind: 'substring', attribute, initial: value });

export const endsWith = (attribute: string, value: string): FilterNode =>
  checkNode({ kind: 'substring', attribute, final: value });

export const contains = (attribute: string, value: string): FilterNode =>
  checkNode({ kind: 'substring', attribute, any: [value] });

export const and = (...filters: DirectoryFilter[]): FilterNode => {
  if (filters.length === 0) throw new Error('and() requires at least one filter');
  return { kind: 'and', filters: filters.map(normalizeFilter) };
};

export const or = (...filters: DirectoryFilter[]): FilterNode => {
  if (filters.length === 0) throw new Error('or() requires at least one filter');
  return { kind: 'or', filters: filters.map(normalizeFilter) };
};

export const not = (filter: DirectoryFilter): FilterNode => ({ kind: 'not', filter: normalizeFilter(filter) });

const FILTER_KINDS = new Set(['eq', 'present', 'substring', 'and', 'or', 'not']);

function isFilterNode(value: DirectoryFilter): value is FilterNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    typeof value.kind === 'string' &&
    FILTER_KINDS.has(value.kind)
  );
}

function normalizeFilter(spec: DirectoryFilter): FilterNode {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error(
      'LDAP filter must be a structured filter object (e.g. { uid: "ada" } or eq("uid", "ada")), never a raw filter string',
    );
  }
  if (isFilterNode(spec)) return checkNode(spec);
  const entries = Object.entries(spec);
  if (entries.length === 0) {
    throw new Error('LDAP filter map must specify at least one attribute: an empty filter {} matches everything');
  }
  const nodes = entries.map(([attribute, value]) => {
    assertAttr(attribute);
    assertValue('filter', attribute, value);
    return { kind: 'eq' as const, attribute, value };
  });
  return nodes.length === 1 ? nodes[0] : { kind: 'and', filters: nodes };
}

/** Converts a `DirectoryFilter` into an `ldapts` ASN.1 `Filter` object (zero filter-string parsing or concatenation). */
export function buildLdapFilter(spec: DirectoryFilter): Filter {
  const node = normalizeFilter(spec);
  switch (node.kind) {
    case 'eq':
      assertAttr(node.attribute);
      return new EqualityFilter({ attribute: node.attribute, value: node.value });
    case 'present':
      assertAttr(node.attribute);
      return new PresenceFilter({ attribute: node.attribute });
    case 'substring':
      assertAttr(node.attribute);
      return new SubstringFilter({
        attribute: node.attribute,
        ...(node.initial !== undefined ? { initial: node.initial } : {}),
        ...(node.any !== undefined ? { any: node.any } : {}),
        ...(node.final !== undefined ? { final: node.final } : {}),
      });
    case 'and':
      if (node.filters.length === 0) throw new Error('and() requires at least one filter');
      return new AndFilter({ filters: node.filters.map(buildLdapFilter) });
    case 'or':
      if (node.filters.length === 0) throw new Error('or() requires at least one filter');
      return new OrFilter({ filters: node.filters.map(buildLdapFilter) });
    case 'not':
      return new NotFilter({ filter: buildLdapFilter(node.filter) });
  }
}

/** Formats a `DirectoryFilter` as an RFC 4515 escaped filter string (for diagnostics and error messages). */
export function formatLdapFilter(spec: DirectoryFilter): string {
  const node = normalizeFilter(spec);
  switch (node.kind) {
    case 'eq':
      return `(${node.attribute}=${escapeFilterValue(node.value)})`;
    case 'present':
      return `(${node.attribute}=*)`;
    case 'substring': {
      const initial = node.initial !== undefined ? escapeFilterValue(node.initial) : '';
      const middle = (node.any ?? []).map(escapeFilterValue).join('*');
      const final = node.final !== undefined ? escapeFilterValue(node.final) : '';
      const body = middle ? `${initial}*${middle}*${final}` : `${initial}*${final}`;
      return `(${node.attribute}=${body})`;
    }
    case 'and':
      return `(&${node.filters.map(formatLdapFilter).join('')})`;
    case 'or':
      return `(|${node.filters.map(formatLdapFilter).join('')})`;
    case 'not':
      return `(!${formatLdapFilter(node.filter)})`;
  }
}

function toDirectoryEntry(raw: Entry): DirectoryEntry {
  const { dn, ...rest } = raw;
  return { dn, attributes: rest };
}

function assertDn(dn: string, context: string): void {
  if (typeof dn !== 'string' || dn.trim() === '') throw new Error(`${context}: DN must be a non-empty string`);
  if (dn.trim().startsWith('(')) {
    throw new Error(
      `${context}: expected a DN, not a raw LDAP filter string (pass a structured filter like { uid: "ada" } or eq("uid", "ada"))`,
    );
  }
}

export class Directory {
  readonly url: string;
  readonly baseDn: string;
  readonly bindDn: string;
  readonly #bindPassword: string;
  readonly #client: Client;
  readonly #guard: DependencyGuard;

  private constructor(config: DirectoryConfig, client: Client, guard: DependencyGuard) {
    this.url = config.url;
    this.baseDn = config.baseDn;
    this.bindDn = config.bindDn;
    this.#bindPassword = config.bindPassword;
    this.#client = client;
    this.#guard = guard;
  }

  static async connect(config: DirectoryConfig, guard: DependencyGuard = () => undefined): Promise<Directory> {
    const client = new Client({ url: config.url, timeout: 10_000, connectTimeout: 10_000 });
    const dir = new Directory(config, client, guard);
    try {
      await client.bind(config.bindDn, config.bindPassword);
    } catch (error) {
      await client.unbind().catch(() => undefined);
      throw dir.#sanitizeError(`LDAP bind failed for ${config.bindDn} at ${config.url}`, error);
    }
    return dir;
  }

  [inspect.custom](): string {
    return `Directory { url: ${JSON.stringify(this.url)}, baseDn: ${JSON.stringify(this.baseDn)}, bindDn: ${JSON.stringify(this.bindDn)} }`;
  }

  toJSON(): { url: string; baseDn: string; bindDn: string } {
    return { url: this.url, baseDn: this.baseDn, bindDn: this.bindDn };
  }

  #mask(text: string, extraSecret?: string): string {
    let out = text;
    if (this.#bindPassword) out = out.replaceAll(this.#bindPassword, '[REDACTED]');
    if (extraSecret) out = out.replaceAll(extraSecret, '[REDACTED]');
    return out;
  }

  #sanitizeError(prefix: string, error: unknown, extraSecret?: string): Error {
    const detail = error instanceof Error ? error.message : String(error);
    return new Error(this.#mask(`${prefix}: ${detail}`, extraSecret));
  }

  /** Searches under `base` using a structured, RFC 4515-safe `filter`. */
  async search(base: string, filter: DirectoryFilter, attributes?: string[]): Promise<DirectoryEntry[]> {
    assertDn(base, 'directory.search');
    const ldapFilter = buildLdapFilter(filter);
    try {
      const { searchEntries } = await this.#client.search(base, {
        scope: 'sub',
        filter: ldapFilter,
        ...(attributes ? { attributes } : {}),
      });
      return searchEntries.map(toDirectoryEntry);
    } catch (error) {
      throw this.#sanitizeError(`LDAP search under ${base} with ${formatLdapFilter(filter)} failed`, error);
    }
  }

  private async lookupTarget(
    target: string | DirectoryFilter,
    base: string,
    attributes?: string[],
  ): Promise<{ entries: DirectoryEntry[]; label: string }> {
    if (typeof target === 'string') {
      assertDn(target, 'directory.expectEntry');
      try {
        const { searchEntries } = await this.#client.search(target, {
          scope: 'base',
          filter: new PresenceFilter({ attribute: 'objectClass' }),
          ...(attributes ? { attributes } : {}),
        });
        return { entries: searchEntries.map(toDirectoryEntry), label: `DN ${JSON.stringify(target)}` };
      } catch (error) {
        if (error instanceof NoSuchObjectError) {
          // "No such object" means absent only when the DN could exist: under a base that is there. A DN outside the
          // base, or under a base that does not exist, is a typo, and it must not pass as "nothing there".
          await this.#assertCouldExist(target, base);
          return { entries: [], label: `DN ${JSON.stringify(target)}` };
        }
        throw this.#sanitizeError(`LDAP lookup of ${target} failed`, error);
      }
    }
    const ldapFilter = buildLdapFilter(target);
    const label = `${formatLdapFilter(target)} under ${base}`;
    try {
      const { searchEntries } = await this.#client.search(base, {
        scope: 'sub',
        filter: ldapFilter,
        ...(attributes ? { attributes } : {}),
      });
      return { entries: searchEntries.map(toDirectoryEntry), label };
    } catch (error) {
      // A search under a base that does not exist is an error, never "no entries": a mistyped base would pass for ever.
      throw this.#sanitizeError(`LDAP search ${label} failed`, error);
    }
  }

  async #assertCouldExist(dn: string, base: string): Promise<void> {
    const normalize = (value: string) =>
      value
        .replace(/\s*,\s*/g, ',')
        .trim()
        .toLowerCase();
    const wanted = normalize(dn);
    const anchor = normalize(base);
    if (wanted !== anchor && !wanted.endsWith(`,${anchor}`))
      throw new Error(
        `LDAP DN ${JSON.stringify(dn)} is not under the base ${JSON.stringify(base)}: a DN that cannot exist there would ` +
          `read as absent for ever. Fix the DN, or pass { base } for the subtree it belongs to`,
      );
    try {
      await this.#client.search(base, { scope: 'base', filter: new PresenceFilter({ attribute: 'objectClass' }) });
    } catch (error) {
      throw this.#sanitizeError(`LDAP base ${base} could not be read, so ${dn} cannot be called absent`, error);
    }
  }

  /** Waits for an entry matching a DN or structured `DirectoryFilter` to appear within `timeoutMs`. */
  async expectEntry(
    dnOrFilter: string | DirectoryFilter,
    { base = this.baseDn, attributes, timeoutMs = 10_000, pollMs = 100 }: DirectoryExpectOptions = {},
  ): Promise<DirectoryEntry> {
    if (typeof dnOrFilter === 'string') assertDn(dnOrFilter, 'directory.expectEntry');
    else buildLdapFilter(dnOrFilter);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const result = await this.lookupTarget(dnOrFilter, base, attributes);
      if (result.entries.length > 0) return result.entries[0];
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`No LDAP entry matching ${result.label} appeared within ${timeoutMs} ms`);
      await sleep(Math.min(pollMs, remaining));
    }
  }

  /** Asserts that no entry matches the DN or structured `DirectoryFilter` during `waitMs`. */
  async expectNone(
    dnOrFilter: string | DirectoryFilter,
    { base = this.baseDn, waitMs = 1_500, pollMs = 100 }: DirectoryExpectNoneOptions = {},
  ): Promise<void> {
    if (typeof dnOrFilter === 'string') assertDn(dnOrFilter, 'directory.expectNone');
    else buildLdapFilter(dnOrFilter);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const { entries, label } = await this.lookupTarget(dnOrFilter, base);
      if (entries.length > 0)
        throw new Error(`Expected no LDAP entry matching ${label}, found ${JSON.stringify(entries[0].dn)}`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await sleep(Math.min(pollMs, remaining));
    }
  }

  /**
   * Tests whether a user can authenticate with `dn` and `password` on a separate connection (for asserting "the
   * service provisioned a user who can log in"). Returns `false` on empty password (never performs an RFC 4513
   * unauthenticated bind) or rejected credentials; rethrows transport errors with the password masked.
   *
   * A bind is not free of side effects: a failed one counts against the account under a password policy (ppolicy
   * lockout after N failures) and a good one can update `authTimestamp` / lastbind. So it is a guarded write
   * (`<dependency>:bind`): a non-disposable environment refuses it unless `allowWrites` lists it.
   */
  async canBind(dn: string, password: string): Promise<boolean> {
    assertDn(dn, 'directory.canBind');
    if (typeof password !== 'string' || password === '') return false;
    this.#guard('bind');
    const probe = new Client({ url: this.url, timeout: 10_000, connectTimeout: 10_000 });
    try {
      await probe.bind(dn, password);
      return true;
    } catch (error) {
      if (
        error instanceof InvalidCredentialsError ||
        error instanceof NoSuchObjectError ||
        error instanceof UnwillingToPerformError
      ) {
        return false;
      }
      throw this.#sanitizeError(`LDAP canBind probe failed for ${dn}`, error, password);
    } finally {
      await probe.unbind().catch(() => undefined);
    }
  }

  /** Adds a new LDAP entry (guarded write: `<dependency>:add`). */
  async add(dn: string, entry: Record<string, string | string[]>): Promise<void> {
    assertDn(dn, 'directory.add');
    this.#guard('add');
    try {
      await this.#client.add(dn, entry);
    } catch (error) {
      throw this.#sanitizeError(`LDAP add ${dn} failed`, error);
    }
  }

  /** Modifies an existing LDAP entry (guarded write: `<dependency>:modify`). */
  async modify(dn: string, changes: DirectoryChange[]): Promise<void> {
    assertDn(dn, 'directory.modify');
    if (changes.length === 0) throw new Error('directory.modify requires at least one change');
    this.#guard('modify');
    const ldapChanges = changes.map((change) => {
      assertAttr(change.attribute);
      const values: string[] | Buffer[] = Array.isArray(change.values)
        ? change.values
        : Buffer.isBuffer(change.values)
          ? [change.values]
          : [change.values];
      return new Change({
        operation: change.operation,
        modification: new Attribute({ type: change.attribute, values }),
      });
    });
    try {
      await this.#client.modify(dn, ldapChanges);
    } catch (error) {
      throw this.#sanitizeError(`LDAP modify ${dn} failed`, error);
    }
  }

  /** Deletes an LDAP entry (guarded write: `<dependency>:delete`). */
  async delete(dn: string): Promise<void> {
    assertDn(dn, 'directory.delete');
    this.#guard('delete');
    try {
      await this.#client.del(dn);
    } catch (error) {
      throw this.#sanitizeError(`LDAP delete ${dn} failed`, error);
    }
  }

  async close(): Promise<void> {
    await this.#client.unbind().catch(() => undefined);
  }
}
