/**
 * Evidence for the acceptance-criteria story (docs/criteria.md): one service, `orders`, whose gate run carries
 * `reports/coverage/criteria.json` (vgate.criteria/1) bound by `verdict.json`, exactly the files `vgate gate` writes
 * and `vgate push` reads. One story (CHECKOUT) with four criteria: an accepted automated criterion with a passing test,
 * an accepted automated criterion that is untested (or, after the fix, passes), an accepted manual criterion with its
 * reason, and a draft.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  summarize,
  validateCriteriaDocument,
  type CriteriaDocument,
  type CriterionResult,
  type StoryResult,
} from '../../../../packages/schema/criteria.ts';
import { REPO } from './stack.ts';

/** The release of this story: one service, so "every service of the release has criteria evidence" is one push. */
export const M4_RELEASE = '1.1.0';
export const M4_SERVICE = 'orders';
export const M4_DIGEST = `sha256:${'d4'.repeat(32)}`;

export const AUTO = 'CHECKOUT-AC1';
export const FIXED = 'CHECKOUT-AC2';
export const MANUAL = 'CHECKOUT-AC3';
export const DRAFT = 'CHECKOUT-AC4';

function write(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

export const repoHead = (): string =>
  execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();

const passed = (id: string, title: string) => [
  { title: `[${id}] ${title}`, file: 'tests/checkout.spec.ts', outcome: 'passed' as const },
];

function criterion(
  c: Partial<CriterionResult> & Pick<CriterionResult, 'id' | 'state' | 'given' | 'when' | 'then'>,
): CriterionResult {
  const defaults: Omit<CriterionResult, 'id' | 'state' | 'given' | 'when' | 'then'> = {
    status: 'accepted',
    verifiedBy: 'auto',
    reason: null,
    priority: null,
    tests: [],
  };
  return { ...defaults, ...c };
}

/** The CHECKOUT story as the gate judged it. `fixed`: the second criterion now has a passing test. */
export function checkoutStory(fixed: boolean): StoryResult {
  return {
    story: 'CHECKOUT',
    title: 'Customers can pay for their cart',
    ticket: 'SHOP-412',
    url: 'https://tracker.tokokopi.example/browse/SHOP-412',
    file: 'regression/orders/criteria/CHECKOUT.yaml',
    criteria: [
      criterion({
        id: AUTO,
        state: 'passed',
        priority: 'high',
        given: 'a signed-in customer with 2 items in the cart',
        when: 'the customer pays with a valid card',
        then: 'an order is created with status paid and the cart is empty',
        tests: passed(AUTO, 'paying a cart creates an order'),
      }),
      criterion({
        id: FIXED,
        state: fixed ? 'passed' : 'untested',
        priority: 'medium',
        given: 'a paid order',
        when: 'the customer opens the order history',
        then: 'the order is listed with its total',
        tests: fixed ? passed(FIXED, 'a paid order shows in the history') : [],
      }),
      criterion({
        id: MANUAL,
        state: 'manual',
        verifiedBy: 'manual',
        reason: 'needs a physical 3-D Secure device until M8',
        given: 'a customer whose card asks for 3-D Secure',
        when: 'the customer approves the challenge on their phone',
        then: 'the order is paid',
      }),
      criterion({
        id: DRAFT,
        status: 'draft',
        state: 'draft',
        given: 'a customer with a coupon',
        when: 'the customer pays',
        then: 'the total is reduced',
      }),
    ],
  };
}

export interface CriteriaGate {
  /** The project directory for `vgate push --root`. */
  dir: string;
  criteriaPath: string;
  sha: string;
  /** The exact bytes of criteria.json, as bound by verdict.json. */
  criteriaSha256: string;
}

/**
 * What `vgate gate --service orders` leaves in <dir>/reports when the service has criteria: verdict.json (failing while
 * a criterion is untested: that is the coverage step's rule), the JUnit of the tests that ran, the step logs and
 * coverage/criteria.json, bound by `criteria: { sha256, summary }`. `marker` makes the evidence distinct from other
 * pushes of the same shape (a bundle's id derives from its verdict's hash). The commit is this repository's HEAD unless
 * `commit` says otherwise.
 */
export function criteriaGate(
  dir: string,
  opts: {
    fixed: boolean;
    marker: number;
    /** Another commit than the release's: a branch build of the same digest. */ commit?: string;
  },
): CriteriaGate {
  const sha = opts.commit ?? repoHead();
  const startedAt = new Date(Date.now() - 5 * 60_000 - opts.marker).toISOString();
  const stories = [checkoutStory(opts.fixed)];
  const doc: CriteriaDocument = {
    schema: 'vgate.criteria/1',
    service: M4_SERVICE,
    commit: sha,
    startedAt,
    summary: summarize(stories),
    stories,
    unknown: [],
  };
  const problems = validateCriteriaDocument(doc);
  if (problems.length > 0) throw new Error(`the fixture is not a valid criteria document: ${problems.join('; ')}`);
  const criteriaText = `${JSON.stringify(doc, null, 2)}\n`;
  const criteriaSha256 = createHash('sha256').update(criteriaText).digest('hex');
  const reports = join(dir, 'reports');
  write(join(dir, 'vgate.yaml'), 'reportsDir: reports\n');
  write(join(reports, 'coverage/criteria.json'), criteriaText);

  const ran = opts.fixed ? 2 : 1;
  const stepsOk = ['selftest', 'typecheck', 'lint', 'test', 'contract'] as const;
  const verdict = {
    schema: 'vgate.verdict/1',
    service: M4_SERVICE,
    environment: 'sit',
    verdict: opts.fixed ? 'pass' : 'fail',
    complete: true,
    startedAt,
    durationMs: 61_000 + opts.marker,
    expectations: {},
    commit: { sha, dirty: false, fingerprint: null },
    steps: [
      ...stepsOk.map((name) => ({
        name,
        status: 'pass',
        exitCode: 0,
        durationMs: 1200,
        log: `reports/gate/${name}.log`,
      })),
      opts.fixed
        ? { name: 'coverage', status: 'pass', exitCode: 0, durationMs: 900, log: 'reports/gate/coverage.log' }
        : {
            name: 'coverage',
            status: 'fail',
            exitCode: 1,
            durationMs: 900,
            log: 'reports/gate/coverage.log',
            tail: [`criterion ${FIXED} has no passing test`],
          },
    ],
    tests: { total: ran, failed: 0, skipped: 0, failures: [], knownFailures: [] },
    coverage: { covered: 4, demanded: 4, excluded: 0, percent: 100, gaps: [], undocumented: [], untested: [] },
    sandbox: { kind: 'declared', sealed: true, outbound: [] },
    evidence: {},
    criteria: { sha256: criteriaSha256, summary: doc.summary },
  };
  write(join(reports, 'verdict.json'), JSON.stringify(verdict, null, 2));
  write(
    join(reports, 'junit/playwright-api.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="${ran}" failures="0"><testsuite name="orders" tests="${ran}" failures="0">` +
      `<testcase classname="tests/checkout.spec.ts" name="[${AUTO}] paying a cart creates an order" time="1.2"/>` +
      (opts.fixed
        ? `<testcase classname="tests/checkout.spec.ts" name="[${FIXED}] a paid order shows in the history" time="0.8"/>`
        : '') +
      '</testsuite></testsuites>\n',
  );
  for (const step of [...stepsOk, 'coverage']) write(join(reports, `gate/${step}.log`), `[${step}] ok\n`);
  return { dir, criteriaPath: join(reports, 'coverage/criteria.json'), sha, criteriaSha256 };
}

/**
 * Changes criteria.json's bytes after verdict.json bound it, as a person (or a script) editing the file by hand
 * would: a criterion's text is reworded and the document is still valid JSON and a valid criteria document.
 */
export function tamperWithCriteria(gate: CriteriaGate): void {
  const text = readFileSync(gate.criteriaPath, 'utf8');
  const edited = text.replace('the order is listed with its total', 'nothing is shown');
  if (edited === text) throw new Error('the tamper did not change criteria.json');
  writeFileSync(gate.criteriaPath, edited);
}

/**
 * The CI context of a push to the repository's default branch on GitHub Actions: the push is on `main`, so the run's
 * branch is `main` (what the project's Criteria page reads) and it belongs to no change under review.
 */
export function mainBranchEnv(sha: string, dir: string): Record<string, string> {
  const event = join(dir, `github-event-main-${sha.slice(0, 8)}.json`);
  write(event, JSON.stringify({ repository: { full_name: 'toko-kopi/shop', default_branch: 'main' } }));
  return {
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_EVENT_PATH: event,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REF_NAME: 'main',
    GITHUB_SHA: sha,
    GITHUB_SERVER_URL: 'https://github.example',
    GITHUB_REPOSITORY: 'toko-kopi/shop',
    GITHUB_RUN_ID: '5151',
    GITHUB_JOB: 'gate',
  };
}
