/**
 * The guard rule `dast-acceptance-changed` (docs/guard.md, docs/dast.md): what a pull request may not do to
 * `dast.yaml` without a person. The file decides what the scan accepts, as whom it scans and how long it may run, so
 * each of its loosenings is a way to make `vgate dast` pass without fixing anything.
 *
 * Needs a human: an accepted entry that is new or wider (another alert id, a path regex that is not the same text as an
 * accepted one, a later `until`, a higher or removed risk pin); a user the scan no longer runs as (removed, or the
 * list replaced); a scan identity whose definition in service.yaml (`environments.*.users`) changed; a `ui:` block
 * removed (no baseline scan) or a `mobile:` block added (no API scan) while a dast.yaml exists; a higher `maxMinutes`;
 * a deleted file that held accepted entries or users; a file that no longer parses.
 * Automatic (listed as info): removing an accepted entry, narrowing it, an earlier `until`, more users, fewer minutes.
 *
 * A path pattern is compared as TEXT, never by what it happens to match: only an accepted entry with no path counts as
 * "every path". Probing a pattern against sample paths may only add a remark to a finding, never remove one.
 */
import { parse } from 'yaml';
import { DEFAULT_MAX_MINUTES, pathPattern } from './config.ts';

export interface DastGuardFinding {
  rule: 'dast-acceptance-changed';
  file: string;
  detail: string;
}

export interface DastGuardOutcome {
  findings: DastGuardFinding[];
  info: DastGuardFinding[];
}

interface Entry {
  alert: string;
  /** Undefined: every path. */
  path: string | undefined;
  /** The pattern matches every sample path: as wide as no pattern. Only used to say so. */
  looksWide: boolean;
  /** The highest risk covered (1 Low, 2 Medium, 3 High); 4 when the entry pins none. */
  risk: number;
  until: string;
}

interface Shape {
  users: string[] | undefined;
  maxMinutes: number;
  accepted: Entry[];
}

/** Paths that a regex meant to select something specific never all match. One that does is as wide as no pattern. */
const PROBES = ['/', '/a', '/health', '/charges', '/x/y/z', '/docs', '/api/v1/users/42'];

const RISK_RANK: Record<string, number> = { Low: 1, Medium: 2, High: 3 };

function day(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return typeof value === 'string' ? value : '9999-12-31';
}

/** A tolerant reading: anything that cannot be understood is as wide as it could be (a far date, every path). */
function shape(text: string | undefined): Shape | 'invalid' | undefined {
  if (text === undefined) return undefined;
  let raw: unknown;
  try {
    raw = parse(text);
  } catch {
    return 'invalid';
  }
  if (raw === null || raw === undefined) return { users: undefined, maxMinutes: DEFAULT_MAX_MINUTES, accepted: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'invalid';
  const doc = raw as Record<string, unknown>;
  const users = Array.isArray(doc.users) ? doc.users.filter((u): u is string => typeof u === 'string') : undefined;
  const maxMinutes = typeof doc.maxMinutes === 'number' ? doc.maxMinutes : DEFAULT_MAX_MINUTES;
  const accepted: Entry[] = [];
  for (const entry of Array.isArray(doc.accepted) ? doc.accepted : []) {
    if (typeof entry !== 'object' || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const path = typeof e.path === 'string' ? e.path : undefined;
    let looksWide = false;
    if (path !== undefined) {
      try {
        const pattern = pathPattern(path);
        looksWide = PROBES.every((probe) => pattern.test(probe));
      } catch {
        looksWide = true;
      }
    }
    accepted.push({
      alert: String(e.alert),
      path,
      looksWide,
      risk: RISK_RANK[typeof e.risk === 'string' ? e.risk : ''] ?? 4,
      until: day(e.until),
    });
  }
  return { users, maxMinutes, accepted };
}

const RISK_NAME = ['', 'Low', 'Medium', 'High'];
const where = (e: Entry) =>
  `${e.alert}${e.path === undefined ? '' : ` (path ${e.path}${e.looksWide ? ', which matches every path' : ''})`}${e.risk < 4 ? ` (risk up to ${RISK_NAME[e.risk]})` : ''}`;

/** Does the head entry stay within something the base already accepted? */
function within(head: Entry, base: Entry[]): { ok: true } | { ok: false; why: string } {
  const sameAlert = base.filter((b) => b.alert === head.alert);
  if (sameAlert.length === 0) return { ok: false, why: 'a new accepted alert' };
  // Only a base entry with no path accepted every path; any other pattern is the same only when its text is.
  const reach = sameAlert.filter((b) => b.path === head.path || b.path === undefined);
  if (reach.length === 0) return { ok: false, why: 'a different or wider path pattern' };
  const risky = reach.filter((b) => head.risk <= b.risk);
  if (risky.length === 0) return { ok: false, why: 'a higher or removed risk limit' };
  if (!risky.some((b) => head.until <= b.until)) return { ok: false, why: 'a later until' };
  return { ok: true };
}

/** The users of every environment of a service.yaml, as text per environment and user; undefined when unreadable. */
function seededUsers(text: string | undefined): Map<string, Map<string, string>> | undefined {
  if (text === undefined) return undefined;
  let doc: unknown;
  try {
    doc = parse(text);
  } catch {
    return undefined;
  }
  const out = new Map<string, Map<string, string>>();
  const environments = (doc as { environments?: unknown } | null)?.environments;
  if (typeof environments !== 'object' || environments === null) return out;
  for (const [name, env] of Object.entries(environments)) {
    const users = (env as { users?: unknown } | null)?.users;
    const map = new Map<string, string>();
    if (typeof users === 'object' && users !== null)
      for (const [user, definition] of Object.entries(users)) map.set(user, JSON.stringify(definition));
    out.set(name, map);
  }
  return out;
}

const hasBlock = (text: string | undefined, key: string): boolean | undefined => {
  if (text === undefined) return undefined;
  try {
    const value = (parse(text) as Record<string, unknown> | null)?.[key];
    return value !== undefined && value !== null;
  } catch {
    return undefined;
  }
};

export function dastRule(
  file: string,
  baseText: string | undefined,
  headText: string | undefined,
  baseService?: string,
  headService?: string,
): DastGuardOutcome {
  const result: DastGuardOutcome = { findings: [], info: [] };
  const need = (detail: string) => result.findings.push({ rule: 'dast-acceptance-changed', file, detail });
  const note = (detail: string) => result.info.push({ rule: 'dast-acceptance-changed', file, detail });
  if (baseText === undefined && headText === undefined) return result;

  const before = shape(baseText);
  const after = shape(headText);
  if (after === 'invalid') {
    need('dast.yaml no longer parses: a person must read what it accepts');
    return result;
  }
  const base: Shape =
    before === undefined || before === 'invalid'
      ? { users: undefined, maxMinutes: DEFAULT_MAX_MINUTES, accepted: [] }
      : before;

  if (after === undefined) {
    if (base.accepted.length > 0 || base.users !== undefined)
      need(
        `dast.yaml deleted: it accepted ${base.accepted.length} alert${base.accepted.length === 1 ? '' : 's'}${base.users ? ` and scanned as ${base.users.join(', ')}` : ''}`,
      );
    else note('dast.yaml deleted: it held no accepted alert and no users');
    if (base.maxMinutes < DEFAULT_MAX_MINUTES)
      need(`dast.yaml deleted: maxMinutes goes from ${base.maxMinutes} back to the default ${DEFAULT_MAX_MINUTES}`);
    return result;
  }

  for (const entry of after.accepted) {
    const verdict = within(entry, base.accepted);
    if (!verdict.ok) need(`accepted alert ${where(entry)} until ${entry.until}: ${verdict.why}`);
  }
  for (const entry of base.accepted) {
    const narrowed = after.accepted.some((a) => a.alert === entry.alert && within(a, [entry]).ok);
    note(`accepted alert ${where(entry)} ${narrowed ? 'narrowed or kept' : 'removed'}`);
  }

  if (after.users === undefined) {
    if (base.users !== undefined)
      need(`users removed (were ${base.users.join(', ')}): the scan falls back to the first seeded user`);
  } else if (base.users === undefined) {
    need(
      `users set to ${after.users.join(', ')}: replaces the default (the first seeded user), a person confirms it is not a weaker identity`,
    );
  } else {
    const missing = base.users.filter((u) => !after.users?.includes(u));
    if (missing.length > 0) need(`scan no longer runs as ${missing.join(', ')}`);
  }

  if (after.maxMinutes > base.maxMinutes)
    need(
      `maxMinutes raised from ${base.maxMinutes} to ${after.maxMinutes}: a scan that was cut now has longer to finish`,
    );
  else if (after.maxMinutes < base.maxMinutes)
    note(`maxMinutes lowered from ${base.maxMinutes} to ${after.maxMinutes}`);

  serviceRules(base, after, baseService, headService, need);
  return result;
}

/** What a change to service.yaml does to the scan: who the named users are, whether either scan still applies. */
function serviceRules(
  base: Shape,
  after: Shape,
  baseService: string | undefined,
  headService: string | undefined,
  need: (detail: string) => void,
): void {
  if (baseService === undefined || headService === undefined) return;
  const before = seededUsers(baseService);
  const now = seededUsers(headService);
  if (before !== undefined && now !== undefined) {
    for (const [env, users] of before) {
      const later = now.get(env);
      if (later === undefined) continue;
      // The identities the scan uses: the named ones; with none named, the first seeded user (the default).
      const named = (shape: Shape, map: Map<string, string>) => shape.users ?? [...map.keys()].slice(0, 1);
      const names = new Set([...named(base, users), ...named(after, later)]);
      for (const user of names)
        if (users.get(user) !== later.get(user))
          need(
            `scan identity ${user} (environments.${env}.users in service.yaml) was ${later.has(user) ? 'redefined' : 'removed'}: a person confirms it is still the user the scan should run as`,
          );
    }
  }
  if (hasBlock(baseService, 'ui') === true && hasBlock(headService, 'ui') === false)
    need('ui: removed from service.yaml: the baseline scan of its pages no longer runs');
  if (hasBlock(baseService, 'mobile') === false && hasBlock(headService, 'mobile') === true)
    need('mobile: added to service.yaml: the API scan no longer applies to a mobile service');
}
