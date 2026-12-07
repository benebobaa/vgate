/**
 * Evidence for the cross-service journey story (docs/journeys.md): what `vgate gate --journey checkout --env sit`
 * leaves in <dir>/reports on a shared environment (the real gate needs Docker and the services; the story crafts the
 * same files): verdict.json with the `journey` block, the JUnit it names and the step logs. `vgate push` sends them as
 * a bundle of kind `journey`.
 *
 * The journey is `checkout`: `orders` calls `payments`. Release 1.2.0 builds `orders` only, so `orders` is a member the
 * release pins by digest and `payments` is a member whose digest only has to exist.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  validateJourneyBlock,
  type JourneyMemberResult,
  type JourneyVerdictBlock,
} from '../../../../packages/schema/journey.ts';

export const JOURNEY = 'checkout';
export const JOURNEY_RELEASE = '1.2.0';
/** The digest of the `payments` member that ran: not a service of the release, so any digest will do. */
export const JOURNEY_PAYMENTS_DIGEST = `sha256:${'e5'.repeat(32)}`;

function write(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

export interface JourneyRunOptions {
  /** The commit the run judged. */
  sha: string;
  /** Makes the evidence distinct from other pushes of the same shape (a bundle's id derives from its verdict's hash). */
  marker: number;
  /** The digest `orders` ran on, or null for a member that ran without one (a partial run). */
  ordersDigest: string | null;
  /** The word the journey's verdict says. Default: pass. */
  verdict?: 'pass' | 'fail';
  /** `vgate gate --journey` writes `complete: false` for a run that left steps out, or is partial. Default: true. */
  complete?: boolean;
}

/** Writes the reports of one journey run on the shared sit environment under `dir`; returns the journey block. */
export function journeyRun(dir: string, opts: JourneyRunOptions): JourneyVerdictBlock {
  const startedAt = new Date(Date.now() - 4 * 60_000 - opts.marker).toISOString();
  const members: JourneyMemberResult[] = [
    { name: 'orders', service: 'orders', image: null, digest: opts.ordersDigest },
    { name: 'payments', service: 'payments', image: null, digest: JOURNEY_PAYMENTS_DIGEST },
  ];
  // A shared environment does not measure the traffic on an edge: `bytes` is null.
  const block: JourneyVerdictBlock = {
    name: JOURNEY,
    env: 'sit',
    sealed: false,
    members,
    edges: [{ from: 'orders', dependency: 'payments', to: 'payments', contract: 'compatible', bytes: null }],
    notRun: [],
  };
  const problems = validateJourneyBlock(block);
  if (problems.length > 0) throw new Error(`the fixture is not a valid journey block: ${problems.join('; ')}`);

  const passed = (opts.verdict ?? 'pass') === 'pass';
  const reports = join(dir, 'reports');
  write(join(dir, 'vgate.yaml'), 'reportsDir: reports\n');
  const steps = ['typecheck', 'lint', 'wiring', 'test', 'coverage'] as const;
  const verdict = {
    schema: 'vgate.verdict/1',
    service: JOURNEY,
    environment: 'sit',
    verdict: opts.verdict ?? 'pass',
    complete: opts.complete ?? true,
    startedAt,
    durationMs: 48_000 + opts.marker,
    expectations: {},
    commit: { sha: opts.sha, dirty: false, fingerprint: null },
    steps: steps.map((name) => ({
      name,
      status: !passed && name === 'test' ? 'fail' : 'pass',
      exitCode: !passed && name === 'test' ? 1 : 0,
      durationMs: 900,
      log: `reports/gate/${name}.log`,
    })),
    tests: { total: 3, failed: passed ? 0 : 1, skipped: 0, failures: [], knownFailures: [] },
    journey: block,
    sandbox: { kind: 'script', sealed: false, outbound: [] },
    evidence: { junit: ['reports/junit/playwright-journey.xml'], logs: steps.map((s) => `reports/gate/${s}.log`) },
  };
  write(join(reports, 'verdict.json'), JSON.stringify(verdict, null, 2));
  const cases = [
    'a customer pays and the ledger books it',
    'a declined card leaves the order unpaid',
    'a refund is booked against the payment',
  ];
  write(
    join(reports, 'junit/playwright-journey.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="3" failures="${passed ? 0 : 1}"><testsuite name="checkout" tests="3" failures="${passed ? 0 : 1}">` +
      cases
        .map((name, i) =>
          !passed && i === 2
            ? `<testcase classname="tests/checkout.journey.spec.ts" name="${name}" time="1.1"><failure message="expected 1 ledger entry, got 0"/></testcase>`
            : `<testcase classname="tests/checkout.journey.spec.ts" name="${name}" time="1.1"/>`,
        )
        .join('') +
      '</testsuite></testsuites>\n',
  );
  for (const step of steps) write(join(reports, `gate/${step}.log`), `[${step}] ok\n`);
  return block;
}
