/**
 * Judges a capture (docs/logs.md): every line is checked for sensitive data and, when the service declares a line
 * contract, against it; each line is attributed to the test that caused it. Pure over its input, so every rule is
 * tested without a container. A finding never repeats a value: it holds the line with every match masked.
 */
import type { Detector, LogsConfig } from './config.ts';
import { createScanner, newScanState, type KnownValue } from './detect.ts';
import { traceIdsOf, valueAt, type LogLine } from './lines.ts';
import type { TestWindow } from './trace.ts';

export type Attribution = 'trace' | 'window' | 'run';

export interface LogFinding {
  kind: 'sensitive' | 'contract';
  /** `sensitive` only. */
  detector?: Detector;
  /** What was found: a pattern's name, `card number`, `bearer`, the label of a known value; or the contract rule broken. */
  name: string;
  /** Line number in the raw capture (`<reports>/logs/<service>/app.log`). */
  line: number;
  /** When the capture stamped the line. */
  at?: string;
  /** The tests the line belongs to (at most 5; `testCount` is how many). */
  tests: string[];
  testCount: number;
  attribution: Attribution;
  /** Said when the attribution is not certain: a window shared by several tests, a trace id nobody recorded. */
  note?: string;
  /** How many matches of this detector and name the line holds (sensitive). */
  count?: number;
  /** The line with every match masked, clipped. */
  masked: string;
  /** Contract: what is wrong with the line. */
  message?: string;
}

export interface LogFacts {
  /** The service declares `logs:`. */
  declared: boolean;
  captured: number;
  /** Lines that carry a recorded test's trace id. */
  attributed: number;
  /** Lines with no trace id that fall in a test's window: possibly several tests' at once. */
  windowed: number;
  findings: {
    total: number;
    sensitive: number;
    contract: number;
    byDetector: Partial<Record<Detector | 'contract', number>>;
  };
  /** The first 20, in the order of the capture. */
  first: LogFinding[];
  /** Known values that were not searched, with why (never the value). */
  skippedKnown?: string[];
  /** Set when the capture could not be judged: why. Never a pass. */
  unmeasured?: string;
}

export interface AnalyzeInput {
  lines: LogLine[];
  config: LogsConfig;
  known: KnownValue[];
  windows: TestWindow[];
  /** Start-up ends here: a time (stamped captures) or a line number (a host app's output). */
  readyAt?: number;
  readyLine?: number;
  /** Docker's clock minus this machine's: subtracted from a line's time before it is compared with a test's. */
  clockSkewMs?: number;
  /** Known values the environment did not hand to the scan (ambiguous secrets), said in the facts. */
  skipped?: string[];
}

export const SHOWN_FINDINGS = 20;
const WINDOW_SLACK_MS = 500;
const SHOWN_TESTS = 5;
const MASKED_MAX = 600;

const clip = (text: string, max = MASKED_MAX): string => (text.length <= max ? text : `${text.slice(0, max)}...`);

/** What is wrong with a JSON line, or nothing. The contract of `logs:` (docs/logs.md). */
export function contractProblems(line: LogLine, config: LogsConfig): string[] {
  if (config.format !== 'json') return [];
  if (!line.json) return ['the line is not one JSON object'];
  const problems: string[] = [];
  const missing = config.required.filter((name) => {
    const value = valueAt(line.json!, name);
    return value === undefined || value === null;
  });
  if (missing.length > 0) problems.push(`missing field(s) ${missing.join(', ')}`);
  if (config.levels) {
    const level = valueAt(line.json, config.levelField);
    if (level === undefined || level === null) {
      if (!missing.includes(config.levelField))
        problems.push(`no ${config.levelField} field (allowed: ${config.levels.join(', ')})`);
    } else if (typeof level !== 'string' || !config.levels.includes(level))
      problems.push(
        `${config.levelField} "${(typeof level === 'string' ? level : JSON.stringify(level)).slice(0, 40)}" is not one of ${config.levels.join(', ')}`,
      );
  }
  return problems;
}

export function analyze(input: AnalyzeInput): { facts: LogFacts; findings: LogFinding[] } {
  const { config } = input;
  const skew = input.clockSkewMs ?? 0;
  const scanner = createScanner(config.sensitive, input.known);
  const disabled = new Set<Detector>(config.sensitive.disable);
  const state = newScanState();

  const byTrace = new Map<string, TestWindow>();
  for (const w of input.windows) byTrace.set(w.traceId, w);
  const spans = input.windows
    .map((w) => ({
      test: w.test,
      from: Date.parse(w.startedAt) - WINDOW_SLACK_MS,
      to: Date.parse(w.endedAt) + WINDOW_SLACK_MS,
    }))
    .filter((s) => !Number.isNaN(s.from) && !Number.isNaN(s.to));

  const findings: LogFinding[] = [];
  let attributed = 0;
  let windowed = 0;

  for (const line of input.lines) {
    // Who the line belongs to: the test whose trace id it carries; else the tests running when it was written.
    let tests: string[] = [];
    let attribution: Attribution = 'run';
    let note: string | undefined;
    const traceIds = traceIdsOf(line, config.traceField);
    const own = traceIds.map((id) => byTrace.get(id)).filter((w): w is TestWindow => w !== undefined);
    if (own.length > 0) {
      tests = [...new Set(own.map((w) => w.test))];
      attribution = 'trace';
      attributed++;
    } else {
      if (traceIds.length > 0) note = 'its trace id belongs to no test this run recorded';
      if (line.at !== undefined) {
        const t = line.at - skew;
        const running = [...new Set(spans.filter((s) => t >= s.from && t <= s.to).map((s) => s.test))];
        if (running.length > 0) {
          tests = running;
          attribution = 'window';
          windowed++;
          note = `no trace id: attributed by time, so it may belong to any of the ${running.length} test(s) running then`;
        }
      }
      if (attribution === 'run') note ??= 'no trace id and no test was running: start-up or background work of the app';
    }
    const base = {
      line: line.n,
      ...(line.at === undefined ? {} : { at: new Date(line.at).toISOString() }),
      tests: tests.slice(0, SHOWN_TESTS),
      testCount: tests.length,
      attribution,
      ...(note ? { note } : {}),
    };

    // Sensitive data: every line, whatever the contract says.
    const hits = scanner.hits(line.text, state);
    if (hits.length > 0) {
      const masked = clip(maskWith(line.text, hits));
      const groups = new Map<string, { detector: Detector; name: string; count: number }>();
      for (const hit of hits) {
        if (disabled.has(hit.detector)) continue;
        const key = `${hit.detector}\0${hit.name}`;
        const group = groups.get(key) ?? { detector: hit.detector, name: hit.name, count: 0 };
        group.count++;
        groups.set(key, group);
      }
      for (const group of groups.values())
        findings.push({
          kind: 'sensitive',
          detector: group.detector,
          name: group.name,
          count: group.count,
          masked,
          ...base,
        });
    }

    // The contract: the app's own lines, once it is ready (or all of them, with `startup: strict`).
    if (config.format === 'json') {
      const inStartup =
        config.startup === 'lenient' &&
        ((input.readyAt !== undefined && line.at !== undefined && line.at - skew < input.readyAt) ||
          (line.at === undefined && input.readyLine !== undefined && line.n <= input.readyLine));
      if (!inStartup && line.text.trim() !== '') {
        const problems = contractProblems(line, config);
        if (problems.length > 0)
          findings.push({
            kind: 'contract',
            name: !line.json ? 'not-json' : problems[0].startsWith('missing') ? 'missing-field' : 'level',
            message: problems.join('; '),
            masked: clip(maskWith(line.text, hits)),
            ...base,
          });
      }
    }
  }

  const byDetector: LogFacts['findings']['byDetector'] = {};
  for (const f of findings) {
    const key = f.kind === 'contract' ? 'contract' : f.detector!;
    byDetector[key] = (byDetector[key] ?? 0) + 1;
  }
  const sensitive = findings.filter((f) => f.kind === 'sensitive').length;
  const skipped = [...(input.skipped ?? []), ...scanner.skipped];
  return {
    findings,
    facts: {
      declared: config.declared,
      captured: input.lines.length,
      attributed,
      windowed,
      findings: { total: findings.length, sensitive, contract: findings.length - sensitive, byDetector },
      first: findings.slice(0, SHOWN_FINDINGS),
      ...(skipped.length > 0 ? { skippedKnown: skipped } : {}),
    },
  };
}

/** `text` with the given hits replaced (they are already resolved and in order). */
function maskWith(text: string, hits: Array<{ start: number; end: number; masked: string }>): string {
  let out = '';
  let at = 0;
  for (const hit of hits) {
    out += text.slice(at, hit.start) + hit.masked;
    at = hit.end;
  }
  return out + text.slice(at);
}
