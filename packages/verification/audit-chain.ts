/**
 * The audit log's hash chain, as plain functions (docs/trust.md). The vgate server writes the chain
 * (apps/server/src/audit.ts); the CLI recomputes it from outside (`vgate audit verify`, cli/audit.ts). Both use this one
 * definition, so what the server writes and what an auditor checks can never drift apart.
 *
 * Each entry's hash is sha256(previous hash + canonicalJson({seq, at, projectId, actor, action, target, details})); the
 * first entry's previous hash is 64 zeros. canonicalJson sorts keys by UTF-16 code unit, never by locale, so the hash is
 * the same under any LANG.
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from './signing.ts';

export const GENESIS = '0'.repeat(64);

export interface ChainActor {
  type: 'user' | 'runner' | 'system';
  id?: string;
  name?: string;
}

/** What an entry's hash covers. */
export interface HashedFields {
  seq: number;
  at: string;
  projectId: string | null;
  actor: ChainActor;
  action: string;
  target: string;
  details: Record<string, unknown>;
}

/** An entry as `GET /audit/entries` returns it: the hashed fields, the link to the previous entry and its own hash. */
export interface ChainEntry extends HashedFields {
  prevHash: string;
  hash: string;
}

export function entryHash(prevHash: string, fields: HashedFields): string {
  const actor: ChainActor = { type: fields.actor.type };
  if (fields.actor.id) actor.id = fields.actor.id;
  if (fields.actor.name) actor.name = fields.actor.name;
  // Exactly the hashed fields, whatever else the object carries (a ChainEntry also holds its own hash and link).
  const { seq, at, projectId, action, target, details } = fields;
  return createHash('sha256')
    .update(prevHash + canonicalJson({ seq, at, projectId, actor, action, target, details }))
    .digest('hex');
}

/** Where a walk along the chain stands: the last entry seen and how many were checked. */
export interface ChainState {
  prevHash: string;
  lastSeq: number;
  entries: number;
}

export const chainStart = (): ChainState => ({ prevHash: GENESIS, lastSeq: 0, entries: 0 });

export type ChainBreak =
  | { kind: 'link'; seq: number; expected: string; found: string }
  | { kind: 'hash'; seq: number; expected: string; found: string }
  | { kind: 'order'; seq: number; after: number }
  | { kind: 'shape'; seq: number; reason: string };

const HEX64 = /^[0-9a-f]{64}$/;

/** Whether an untrusted value is an entry with every field the hash needs (a server could answer anything). */
export function chainEntryProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'not an object';
  const e = value as Record<string, unknown>;
  if (!Number.isSafeInteger(e.seq) || (e.seq as number) < 1) return 'seq is not a positive integer';
  if (typeof e.at !== 'string' || Number.isNaN(Date.parse(e.at))) return 'at is not a timestamp';
  if (e.projectId !== null && typeof e.projectId !== 'string') return 'projectId is neither a string nor null';
  const actor = e.actor as Record<string, unknown> | null;
  if (typeof actor !== 'object' || actor === null || !['user', 'runner', 'system'].includes(String(actor.type)))
    return 'actor is not valid';
  if (typeof e.action !== 'string' || typeof e.target !== 'string') return 'action or target is not a string';
  if (typeof e.details !== 'object' || e.details === null || Array.isArray(e.details))
    return 'details is not an object';
  if (typeof e.prevHash !== 'string' || !HEX64.test(e.prevHash)) return 'prevHash is not a SHA-256';
  if (typeof e.hash !== 'string' || !HEX64.test(e.hash)) return 'hash is not a SHA-256';
  return undefined;
}

/**
 * Checks the next entries of a chain against the state so far, one by one: each must come after the previous one, link
 * to its hash and hash to what its fields say. Returns the first break, or null (and moves `state` past the entries).
 */
export function advanceChain(state: ChainState, entries: readonly ChainEntry[]): ChainBreak | null {
  for (const entry of entries) {
    const problem = chainEntryProblem(entry);
    if (problem) return { kind: 'shape', seq: Number((entry as { seq?: unknown })?.seq ?? 0), reason: problem };
    if (entry.seq <= state.lastSeq) return { kind: 'order', seq: entry.seq, after: state.lastSeq };
    if (entry.prevHash !== state.prevHash)
      return { kind: 'link', seq: entry.seq, expected: state.prevHash, found: entry.prevHash };
    const expected = entryHash(state.prevHash, entry);
    if (entry.hash !== expected) return { kind: 'hash', seq: entry.seq, expected, found: entry.hash };
    state.prevHash = entry.hash;
    state.lastSeq = entry.seq;
    state.entries++;
  }
  return null;
}

export function describeBreak(b: ChainBreak): string {
  switch (b.kind) {
    case 'link':
      return `entry ${b.seq} does not follow the entry before it (it links to ${b.found}, the chain before it ends at ${b.expected}): an entry was removed or inserted`;
    case 'hash':
      return `entry ${b.seq} was edited: its fields hash to ${b.expected}, but it says ${b.found}`;
    case 'order':
      return `entry ${b.seq} comes after entry ${b.after}: the chain is not in order`;
    case 'shape':
      return `entry ${b.seq} is not a valid audit entry (${b.reason})`;
  }
}
