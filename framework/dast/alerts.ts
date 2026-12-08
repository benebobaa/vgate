/**
 * ZAP's alerts and the verdict on them (docs/dast.md). Pure: a JSON report of ZAP goes in, rows and findings come out.
 *
 * Fail-closed reading: a High or Medium alert (confidence above "False Positive") that no live acceptance covers
 * blocks; an acceptance past its date asks a person; a scan that was cut, crashed, sent nothing to the app or left no
 * readable report is inconclusive, never a pass.
 */
import type { CheckFinding, CheckVerdict } from '../../packages/schema/checks.ts';
import { maskSensitiveText } from '../deps/recordings.ts';
import { pathPattern, type AcceptedAlert } from './config.ts';

export const RISKS = ['Informational', 'Low', 'Medium', 'High'] as const;
export type Risk = (typeof RISKS)[number];
export const CONFIDENCES = ['False Positive', 'Low', 'Medium', 'High', 'Confirmed'] as const;
export type Confidence = (typeof CONFIDENCES)[number];

/** One alert at one place, as `details.alerts` of the report carries it. */
export interface AlertRow {
  pluginId: string;
  name: string;
  risk: Risk;
  confidence: Confidence;
  method: string;
  path: string;
  param: string;
  /** What ZAP saw, masked: no credential and no card number survives into a report. */
  evidence: string;
  accepted: boolean;
  acceptedUntil?: string;
}

export type RawAlert = Omit<AlertRow, 'accepted' | 'acceptedUntil'>;

/** One ZAP run of a service as one identity. */
export interface ScanRecord {
  kind: 'api' | 'baseline';
  as: string;
  urls: number;
  requests: number;
  durationS: number;
  /** Share (0 to 1, two decimals) of the answers that were 401 or 403, and that were 404; absent when unreadable. */
  rejectedShare?: number;
  notFoundShare?: number;
}

/** Responses by HTTP status code (`{"200": 31, "401": 2}`), as the hook counted them in ZAP's history. */
export type StatusCounts = Record<string, number>;

export interface StatusShares {
  total: number;
  rejected: number;
  notFound: number;
  rejectedShare: number;
  notFoundShare: number;
}

export function statusShares(counts: StatusCounts | undefined): StatusShares | undefined {
  if (counts === undefined) return undefined;
  let total = 0;
  for (const n of Object.values(counts)) total += n;
  const rejected = (counts['401'] ?? 0) + (counts['403'] ?? 0);
  const notFound = counts['404'] ?? 0;
  const share = (n: number) => (total === 0 ? 0 : Math.round((n / total) * 100) / 100);
  return { total, rejected, notFound, rejectedShare: share(rejected), notFoundShare: share(notFound) };
}

/** A user scan is not a scan as that user when this many of its answers were rejections or "not found". */
export const REJECTED_LIMIT = 0.9;
export const NOT_FOUND_LIMIT = 0.9;
/** Where anonymous was mostly turned away, a user must be turned away this much less to count as logged in. */
export const ANON_REJECTED = 0.5;
export const USER_MARGIN = 0.2;

export interface ZapReport {
  version: string;
  alerts: RawAlert[];
}

const EVIDENCE_LIMIT = 300;

/** The forms a literal takes once a scanner or an HTTP stack has touched it. */
function forms(secret: string): string[] {
  const bytes = Buffer.from(secret);
  const out = new Set<string>([secret, encodeURIComponent(secret), bytes.toString('base64')]);
  for (const form of [...out]) {
    // JSON writes "/" as "\/" and HTML writes it as an entity; form posts turn a space into "+".
    out.add(form.replace(/\//g, '\\/'));
    out.add(form.replace(/\//g, '&#x2F;'));
    out.add(form.replace(/\//g, '&#47;'));
    out.add(form.replace(/\//g, '&sol;'));
    out.add(form.replace(/\+/g, '&#x2B;'));
    out.add(form.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
  }
  out.add(encodeURIComponent(secret).replace(/%20/g, '+'));
  out.add(JSON.stringify(secret).slice(1, -1));
  return [...out].filter((form) => form.length >= 4);
}

/** Masks credential shapes, card numbers and every literal in `secrets`; cuts the text to a line a person reads. */
export function maskEvidence(
  text: string,
  secrets: readonly string[] = [],
  limit = EVIDENCE_LIMIT,
  oneLine = true,
): string {
  let out = text;
  // Longest first, so a whole value goes before its pieces.
  const literals = new Set<string>();
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    for (const form of forms(secret)) literals.add(form);
    // A Basic, Bearer or Cookie header carries the secret in pieces: mask each piece (split on white space and on the
    // separators of cookies and lists) in every form as well.
    for (const piece of secret.split(/[\s;,=]+/))
      if (piece.length >= 8) for (const form of forms(piece)) literals.add(form);
  }
  for (const literal of [...literals].sort((a, b) => b.length - a.length)) out = out.split(literal).join('<redacted>');
  out = maskSensitiveText(out);
  if (oneLine) out = out.replace(/\s+/g, ' ').trim();
  return out.length > limit ? `${out.slice(0, limit)}...` : out;
}

const text = (value: unknown): string =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';

/** A single digit as a number or as text; empty text, null, white space and anything else is no code at all. */
function digit(code: unknown): number | undefined {
  if (typeof code === 'number') return Number.isInteger(code) ? code : undefined;
  return typeof code === 'string' && /^\d$/.test(code) ? Number(code) : undefined;
}

function riskOf(code: unknown): Risk | undefined {
  const index = digit(code);
  return index !== undefined && index >= 0 && index < RISKS.length ? RISKS[index] : undefined;
}

function confidenceOf(code: unknown): Confidence | undefined {
  const index = digit(code);
  return index !== undefined && index >= 0 && index < CONFIDENCES.length ? CONFIDENCES[index] : undefined;
}

/** The path of a URL ZAP reports, without query or fragment; the URL as it came when it is not one. */
export function pathOf(uri: string): string {
  try {
    return new URL(uri).pathname || '/';
  } catch {
    return uri;
  }
}

/**
 * Reads ZAP's traditional JSON report. Returns undefined for text that is not a ZAP report at all (a crash that wrote
 * an empty file, an error page): the caller treats that as no evidence. An alert whose risk or confidence cannot be
 * read counts as High: a scanner version this code does not know must not make findings disappear.
 */
export function parseZapReport(raw: string, secrets: readonly string[] = []): ZapReport | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof doc !== 'object' || doc === null) return undefined;
  const top = doc as { '@version'?: unknown; '@programName'?: unknown; site?: unknown };
  if (!Array.isArray(top.site) || !('@version' in top || '@programName' in top)) return undefined;
  const alerts: RawAlert[] = [];
  for (const site of top.site as Array<{ alerts?: unknown }>) {
    if (typeof site !== 'object' || site === null || !Array.isArray(site.alerts)) continue;
    for (const alert of site.alerts as Array<Record<string, unknown>>) {
      const pluginId = text(alert.pluginid) || text(alert.pluginId);
      const name = text(alert.name) || text(alert.alert) || pluginId;
      const risk = riskOf(alert.riskcode) ?? 'High';
      const confidence = confidenceOf(alert.confidence) ?? 'High';
      const instances = Array.isArray(alert.instances) && alert.instances.length > 0 ? alert.instances : [{}];
      for (const instance of instances as Array<Record<string, unknown>>) {
        const evidence = text(instance.evidence) || text(instance.attack) || text(instance.otherinfo);
        alerts.push({
          pluginId,
          name,
          risk,
          confidence,
          method: text(instance.method).toUpperCase() || 'GET',
          path: pathOf(text(instance.uri)),
          param: text(instance.param),
          evidence: maskEvidence(evidence, secrets),
        });
      }
    }
  }
  return { version: text(top['@version']), alerts };
}

const rank = (risk: Risk) => RISKS.indexOf(risk);

/** Same alert at the same place seen by several scans (anonymous and each user): one row, the first evidence. */
export function mergeRows(rows: RawAlert[]): RawAlert[] {
  // A False Positive is dropped before rows merge: it must never stand in for (or hide) the same alert seen as real.
  rows = rows.filter((row) => row.confidence !== 'False Positive');
  const seen = new Map<string, RawAlert>();
  for (const row of rows) {
    const key = [row.pluginId, row.method, row.path, row.param].join('\0');
    const was = seen.get(key);
    if (!was || rank(row.risk) > rank(was.risk)) seen.set(key, row);
  }
  return [...seen.values()];
}

export interface Judgement {
  verdict: CheckVerdict;
  reasons: string[];
  findings: CheckFinding[];
  rows: AlertRow[];
}

export interface ScanOutcome {
  kind: 'api' | 'baseline';
  as: string;
  /** The scan stopped at the time cap. */
  timedOut: boolean;
  /** ...or never started, because too little of the time was left. */
  notStarted?: boolean;
  /** ZAP's exit code: 0 clean, 1 fail, 2 warn are results; anything else (or none) is a crash. */
  exitCode: number | null;
  requests: number | undefined;
  /** Response codes counted in ZAP's history; undefined: the hook could not tell. */
  statuses?: StatusCounts | undefined;
  report: ZapReport | undefined;
}

export interface JudgeInput {
  scans: ScanOutcome[];
  accepted: readonly AcceptedAlert[];
  /** `YYYY-MM-DD`, UTC: an acceptance holds through its `until` day. */
  today: string;
  /** Things the run could not do before or between scans (an identity that would not log in, no contract to scan). */
  problems?: Array<{ id: string; detail: string }>;
}

const MAX_NOTES = 30;
/** The name of the scan with no identity. */
export const ANONYMOUS = 'anonymous';
const label = (scan: Pick<ScanOutcome, 'kind' | 'as'>) => `${scan.kind} scan as ${scan.as}`;

/** The verdict of one `vgate dast` run. */
export function judge(input: JudgeInput): Judgement {
  const findings: CheckFinding[] = [];
  const problems: string[] = [];

  for (const problem of input.problems ?? []) {
    problems.push(problem.detail);
    findings.push({ severity: 'approve', id: problem.id, detail: problem.detail });
  }
  if (input.scans.length === 0) {
    problems.push('no scan ran, so nothing was scanned');
    findings.push({ severity: 'approve', id: 'scan:none', detail: 'no scan ran, so nothing was scanned' });
  }
  for (const scan of input.scans) {
    const who = label(scan);
    const add = (detail: string) => {
      problems.push(`${who}: ${detail}`);
      findings.push({ severity: 'approve', id: `scan:${scan.kind}:${scan.as}`, detail: `${who}: ${detail}` });
    };
    if (scan.notStarted) {
      add('not started: the time limit (maxMinutes) was used up by the scans before it');
      continue;
    }
    if (scan.timedOut) add('stopped at the time limit (maxMinutes) before it finished');
    else if (scan.exitCode === null || ![0, 1, 2].includes(scan.exitCode))
      add(`ZAP exited abnormally (exit ${scan.exitCode === null ? 'none' : scan.exitCode})`);
    if (!scan.report) add('ZAP left no readable JSON report');
    if (scan.requests === undefined) add('the number of requests sent to the app could not be read');
    else if (scan.requests === 0) add('ZAP sent no request to the app, so nothing was scanned');
    else {
      const shares = statusShares(scan.statuses);
      if (shares === undefined || shares.total === 0)
        add('the response codes of the app could not be read, so it cannot be told whether the scan was let in');
      else {
        const percent = (share: number) => `${Math.round(share * 100)} %`;
        if (shares.notFoundShare >= NOT_FOUND_LIMIT)
          add(
            `${percent(shares.notFoundShare)} of ${shares.total} answers were 404: the paths of the contract are not where the app serves them (check the servers base path), so almost nothing was scanned`,
          );
        if (scan.as !== ANONYMOUS) {
          const anon = input.scans
            .filter((other) => other.as === ANONYMOUS && other.kind === scan.kind)
            .map((other) => statusShares(other.statuses))
            .find((other) => other !== undefined);
          if (shares.rejectedShare >= REJECTED_LIMIT)
            add(
              `${percent(shares.rejectedShare)} of ${shares.total} answers were 401 or 403: the app did not accept this identity (an expired or wrong login?), so the scan covered nothing a user can reach`,
            );
          else if (
            anon !== undefined &&
            anon.total > 0 &&
            anon.rejectedShare >= ANON_REJECTED &&
            shares.rejectedShare > anon.rejectedShare - USER_MARGIN
          )
            add(
              `${percent(shares.rejectedShare)} of its answers were 401 or 403 against ${percent(anon.rejectedShare)} for anonymous: the identity was not clearly let in`,
            );
        }
      }
    }
  }

  const merged = mergeRows(input.scans.flatMap((scan) => scan.report?.alerts ?? []));
  const used = new Set<number>();
  const rows: AlertRow[] = [];
  const blocked = new Map<string, CheckFinding>();
  const approved = new Map<string, CheckFinding>();
  const notes = new Map<string, CheckFinding>();

  for (const row of merged) {
    const matching = input.accepted
      .map((entry, index) => ({ entry, index }))
      .filter(
        ({ entry }) =>
          entry.alert === row.pluginId && (entry.path === undefined || pathPattern(entry.path).test(row.path)),
      );
    for (const { index } of matching) used.add(index);
    // An acceptance that pins a risk does not cover an alert that has since risen above it.
    const higher = matching.filter(({ entry }) => entry.risk !== undefined && rank(row.risk) > rank(entry.risk));
    const live = matching.filter(
      ({ entry }) => entry.until >= input.today && (entry.risk === undefined || rank(row.risk) <= rank(entry.risk)),
    );
    const latest = matching
      .map(({ entry }) => entry.until)
      .sort()
      .at(-1);
    const covered = live.length > 0;
    rows.push({ ...row, accepted: covered, ...(latest === undefined ? {} : { acceptedUntil: latest }) });

    const id = `${row.pluginId}:${row.path}`;
    const what = `${row.name} on ${row.method} ${row.path} (risk ${row.risk})`;
    if (rank(row.risk) >= rank('Medium')) {
      if (covered) continue;
      if (matching.length > 0 && !blocked.has(id) && !approved.has(id))
        approved.set(id, {
          severity: 'approve',
          id,
          detail:
            higher.length > 0 && higher.length === matching.length
              ? `${what}: accepted only up to risk ${higher[0]?.entry.risk}, and it is now ${row.risk}; a person must review it`
              : `${what}: accepted until ${latest}, which has passed; a person must renew or fix it`,
        });
      else if (matching.length === 0 && !blocked.has(id)) {
        blocked.set(id, { severity: 'block', id, detail: what });
        approved.delete(id);
      }
    } else if (!notes.has(id)) notes.set(id, { severity: 'note', id, detail: what });
  }

  input.accepted.forEach((entry, index) => {
    if (used.has(index)) return;
    notes.set(`stale:${entry.alert}:${entry.path ?? ''}`, {
      severity: 'note',
      id: `stale:${entry.alert}`,
      detail: `accepted alert ${entry.alert}${entry.path ? ` (path ${entry.path})` : ''} matched nothing in this scan: remove it if the alert is gone`,
    });
  });

  const noteList = [...notes.values()];
  const shownNotes =
    noteList.length > MAX_NOTES
      ? [
          ...noteList.slice(0, MAX_NOTES),
          {
            severity: 'note' as const,
            id: 'notes',
            detail: `${noteList.length - MAX_NOTES} more Low and Informational alerts: see reports/dast/`,
          },
        ]
      : noteList;
  findings.push(...blocked.values(), ...approved.values(), ...shownNotes);

  const reasons: string[] = [];
  let verdict: CheckVerdict;
  if (blocked.size > 0) {
    verdict = 'breach';
    const risk = (id: string) => merged.find((r) => `${r.pluginId}:${r.path}` === id)?.risk;
    const high = [...blocked.keys()].filter((id) => risk(id) === 'High').length;
    reasons.push(
      `${blocked.size} unaccepted High or Medium alert${blocked.size === 1 ? '' : 's'}${high > 0 ? ` (${high} High)` : ''}: ${[...blocked.values()][0]?.detail ?? ''}`,
    );
  } else if (problems.length > 0) {
    verdict = 'inconclusive';
    reasons.push(...problems);
  } else if (approved.size > 0) {
    verdict = 'needs-review';
    reasons.push(
      `${approved.size} accepted alert${approved.size === 1 ? '' : 's'} past the accepted date: ${[...approved.values()][0]?.detail ?? ''}`,
    );
  } else {
    verdict = 'pass';
    reasons.push(
      merged.length === 0
        ? 'ZAP found no alert'
        : `no unaccepted High or Medium alert (${merged.length} alert${merged.length === 1 ? '' : 's'} in all, Low and Informational shown as notes)`,
    );
  }
  if (verdict === 'breach') reasons.push(...problems);
  if (verdict === 'breach' || verdict === 'inconclusive') {
    if (approved.size > 0)
      reasons.push(`${approved.size} accepted alert${approved.size === 1 ? '' : 's'} past the accepted date`);
  }
  return { verdict, reasons, findings, rows };
}
