/**
 * The log step of the gate (docs/logs.md): reads what the capture holds once the tests have run, judges it, writes
 * `<reports>/logs/findings.jsonl` (masked) and answers with the verdict's `logs` facts. Nothing here ever passes on
 * nothing: a capture that stopped, lost lines or holds no line is `unmeasured`, with the reason.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServiceConfig } from '../config.ts';
import { DEFAULT_LOGS } from './config.ts';
import { analyze, type LogFacts, type LogFinding } from './analyze.ts';
import {
  captureFileOf,
  captureState,
  dockerLineCount,
  lineCountOf,
  logsDirOf,
  readCapture,
  settleCapture,
} from './capture.ts';
import { readEnvironmentSecrets, recordedKnown, seededUserSecrets } from './known.ts';
import { parseLine, type LogLine } from './lines.ts';
import { readTestWindows } from './trace.ts';

export const FINDINGS_FILE = 'findings.jsonl';

export interface JudgeOptions {
  /** Tests only: how the capture is compared with Docker's own lines. */
  settle?: { held?: () => Promise<number>; expected?: () => Promise<number | undefined>; timeoutMs?: number };
}

export function findingsPath(reportsDir: string): string {
  return join(reportsDir, 'logs', FINDINGS_FILE);
}

function writeFindings(reportsDir: string, service: string, findings: LogFinding[]): void {
  mkdirSync(join(reportsDir, 'logs'), { recursive: true });
  writeFileSync(findingsPath(reportsDir), findings.map((f) => `${JSON.stringify({ service, ...f })}\n`).join(''));
}

/** The lines of a capture file, parsed; a last line with no newline yet is a line too. */
export function readCaptureLines(file: string, stamped: boolean): LogLine[] {
  const text = readFileSync(file, 'utf8');
  if (text === '') return [];
  const raw = text.split('\n');
  if (raw[raw.length - 1] === '') raw.pop();
  return raw.map((line, index) => parseLine(line, index + 1, stamped));
}

/** Facts for a run whose logs could not be judged at all: nothing was measured, and it says why. */
export const unmeasuredFacts = (declared: boolean, unmeasured: string): LogFacts => ({
  declared,
  captured: 0,
  attributed: 0,
  windowed: 0,
  findings: { total: 0, sensitive: 0, contract: 0, byDetector: {} },
  first: [],
  unmeasured,
});

/**
 * The logs facts of the run that just ran its tests, or undefined when there is nothing to say: no capture and no
 * `logs:` declared (a script service nobody asked to capture).
 */
export async function judgeLogs(
  svc: Pick<ServiceConfig, 'name' | 'logs' | 'env' | 'environment'>,
  reportsDir: string,
  options: JudgeOptions = {},
): Promise<LogFacts | undefined> {
  const config = svc.logs ?? DEFAULT_LOGS;
  const declared = config.declared;
  const info = readCapture(reportsDir, svc.name);
  if (!info) {
    if (!declared) return undefined;
    const reason = svc.environment
      ? 'no log capture exists for this run: start the environment again with `vgate up`, which starts it'
      : 'the service runs from its stack.sh: vgate captures only the output of an app it starts itself (a declared environment)';
    writeFindings(reportsDir, svc.name, []);
    return unmeasuredFacts(true, reason);
  }
  const dir = logsDirOf(reportsDir, svc.name);
  const file = captureFileOf(reportsDir, svc.name);

  const reasons: string[] = [];
  const state = captureState(reportsDir, svc.name);
  if (!state.running) reasons.push(state.reason ?? 'the capture is not running');
  if (info.kind === 'docker' && existsSync(file)) {
    const settled = await settleCapture({
      held: options.settle?.held ?? (() => lineCountOf(file)),
      expected: options.settle?.expected ?? (() => dockerLineCount(info)),
      timeoutMs: options.settle?.timeoutMs,
    });
    if (!settled.ok) reasons.push(settled.reason);
  }

  const lines = existsSync(file) ? readCaptureLines(file, info.stamped) : [];
  if (lines.length === 0 && reasons.length === 0)
    reasons.push('the capture holds no line: the app writes nothing to stdout or stderr (logs shipped elsewhere?)');

  const environment = readEnvironmentSecrets(dir);
  const { facts, findings } = analyze({
    lines,
    config,
    known: [...environment.known, ...seededUserSecrets(svc), ...recordedKnown(dir)],
    windows: readTestWindows(dir),
    readyAt: info.readyAt === undefined ? undefined : Date.parse(info.readyAt),
    readyLine: info.readyLine,
    clockSkewMs: info.clockSkewMs,
    skipped: environment.skipped,
  });
  writeFindings(reportsDir, svc.name, findings);
  return reasons.length > 0 ? { ...facts, unmeasured: reasons.join('; ') } : facts;
}
