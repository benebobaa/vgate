/**
 * The mock server's cross-service journeys (docs/journeys.md, apps/server/openapi.yaml tag `journeys`): invented
 * example data for the fictional Toko Kopi, and a copy of the `requireJourneys` rule computed from it the way the server
 * computes it from signed journey runs:
 *
 * - the run that counts for a release at a stage is the newest completed journey run of the release's commit there
 *   whose members that are a service of the release name exactly the release's digest for it, and whose every other
 *   member carries a digest. None counts: `run: null`, with the reasons (a run of another commit, another digest, or a
 *   member without a digest never counts);
 * - a stage's rule is met when each required journey has a counting run that passed and is not partial. A failed
 *   journey blocks; missing evidence (no run that counts, a partial run, a verdict that needs a person) only waits.
 *
 * The wording of the first reason is docs/journeys.md's own ("checkout has no journey run of the release commit at
 * sit"); the others are in the same style. The server never recomputes a verdict and neither does this mock.
 */
import { createHash } from 'node:crypto';
import type {
  BuildRef,
  JourneyEdge,
  JourneyMember,
  JourneyRun,
  ProjectJourneys,
  ReleaseJourneys,
  Stage,
  StageJourney,
  StageJourneys,
} from '../../src/api/types.ts';
import type { ReleaseRecord } from './fixtures.ts';
import type { releaseOf } from './releases.ts';

/** release version -> stage -> the journey runs the server holds for that release's stage (any commit, any digest). */
export type ReleaseJourneyData = Record<string, Record<string, JourneyRun[]>>;

export const JOURNEY_RUN_IDS = {
  checkoutMain: '9b1e0c00-0000-4000-8000-000000000001',
  refundMain: '9b1e0c00-0000-4000-8000-000000000002',
  loyaltyMain: '9b1e0c00-0000-4000-8000-000000000003',
  checkoutFeature: '9b1e0c00-0000-4000-8000-000000000004',
};

const at = (minutesAgo: number) => new Date(Date.parse('2026-11-27T09:30:00Z') - minutesAgo * 60_000).toISOString();
const dg = (seed: string) => `sha256:${createHash('sha256').update(seed).digest('hex')}`;
const hash = (seed: string) => createHash('sha1').update(seed).digest('hex').slice(0, 6);

/** The commit of the example main branch (the same the Criteria fixtures use). */
export const MAIN_SHA = 'c0ffee1234567890c0ffee1234567890c0ffee12';
/** The external fraud service the checkout journey pins by digest. */
export const FRAUD_DIGEST = dg('fraud@4f0c');
export const LEDGER_DIGEST = dg('ledger@2.2.0');

export interface MembersOptions {
  sealed: boolean;
  /** Digests of a shared environment's members (a missing one is a member without a digest). */
  orders?: string | null;
  payments?: string | null;
  ledger?: string | null;
  fraud?: string | null;
}

/** The checkout journey's members: three services of the project and one from outside it. */
export function checkoutMembers(o: MembersOptions): JourneyMember[] {
  const service = (name: string, digest: string | null | undefined): JourneyMember => ({
    name,
    service: name,
    image: o.sealed ? `vgate/${name}-app:${hash(name)}` : null,
    digest: o.sealed ? null : (digest ?? null),
  });
  return [
    service('orders', o.orders),
    service('payments', o.payments),
    service('ledger', o.ledger),
    {
      name: 'fraud',
      service: null,
      image: `registry.example/fraud@${FRAUD_DIGEST}`,
      digest: o.fraud === undefined ? FRAUD_DIGEST : o.fraud,
    },
  ];
}

export const edge = (
  from: string,
  dependency: string,
  to: string,
  contract: JourneyEdge['contract'] = 'compatible',
  bytes: number | null = null,
): JourneyEdge => ({ from, dependency, to, contract, bytes });

/** The checkout journey's wiring; a sealed run measures each edge, a shared environment does not. */
export function checkoutEdges(sealed: boolean): JourneyEdge[] {
  return [
    edge('orders', 'payments', 'payments', 'compatible', sealed ? 18234 : null),
    edge('payments', 'fraud', 'fraud', 'compatible', sealed ? 4120 : null),
    edge('orders', 'ledger', 'ledger', 'compatible', sealed ? 9310 : null),
  ];
}

export function journeyRun(o: Partial<JourneyRun> & Pick<JourneyRun, 'journey' | 'runId'>): JourneyRun {
  const sealed = o.sealed ?? true;
  return {
    commitSha: MAIN_SHA,
    env: sealed ? 'local' : 'sit',
    sealed,
    verdict: 'pass',
    outcome: 'passed',
    partial: false,
    at: at(45),
    members: checkoutMembers({ sealed }),
    edges: checkoutEdges(sealed),
    notRun: [],
    ...o,
  };
}

/** What each branch has: the newest completed run of each journey. */
export function journeyRunsFixture(): Record<string, JourneyRun[]> {
  return {
    main: [
      // sealed, passed, every edge compatible and exercised
      journeyRun({ journey: 'checkout', runId: JOURNEY_RUN_IDS.checkoutMain }),
      // on the shared sit environment, passed; the two @sealed tests did not run there
      journeyRun({
        journey: 'refund',
        runId: JOURNEY_RUN_IDS.refundMain,
        sealed: false,
        at: at(300),
        members: [
          { name: 'orders', service: 'orders', image: null, digest: dg('orders@1.4.0') },
          { name: 'payments', service: 'payments', image: null, digest: dg('payments@1.4.0') },
        ],
        edges: [edge('orders', 'payments', 'payments')],
        notRun: ['refund after a cut connection @sealed', 'a slow ledger delays the receipt @sealed'],
      }),
      // failed: the loyalty service dropped a field orders still reads, and nothing crossed the edge
      journeyRun({
        journey: 'loyalty',
        runId: JOURNEY_RUN_IDS.loyaltyMain,
        verdict: 'fail',
        outcome: 'failed',
        at: at(900),
        members: [
          { name: 'orders', service: 'orders', image: `vgate/orders-app:${hash('orders')}`, digest: null },
          { name: 'loyalty', service: 'loyalty', image: `vgate/loyalty-app:${hash('loyalty')}`, digest: null },
        ],
        edges: [edge('orders', 'loyalty', 'loyalty', 'breaking', 0)],
      }),
    ],
    'feat/bulk-discount': [
      journeyRun({
        journey: 'checkout',
        runId: JOURNEY_RUN_IDS.checkoutFeature,
        commitSha: '9a8b7c6d5e4f30219a8b7c6d5e4f30219a8b7c6d',
      }),
    ],
  };
}

/** GET /projects/{slug}/journeys: the newest run of each journey on the branch, by journey name. */
export function projectJourneys(runs: Record<string, JourneyRun[]>, branch: string, only?: string): ProjectJourneys {
  const all = [...(runs[branch] ?? [])].sort((a, b) => a.journey.localeCompare(b.journey));
  return { branch, journeys: only ? all.filter((r) => r.journey === only) : all };
}

// ----------------------------------------------------------------------------------------------- a release

/** Whether a run names, for every member, a digest the release accepts; else why not. */
function whyNotCounting(run: JourneyRun, builds: readonly BuildRef[]): string | null {
  for (const m of run.members) {
    const build = m.service === null ? undefined : builds.find((b) => b.service === m.service);
    if (m.digest === null) return `member ${m.name} has no digest`;
    if (build && m.digest !== build.digest)
      return `member ${m.name} is on ${m.digest}, not the release's ${build.digest}`;
  }
  return null;
}

/** The run of this journey that counts for the release at the stage, and why none does. */
export function countingRun(
  runs: readonly JourneyRun[] | undefined,
  journey: string,
  rec: Pick<ReleaseRecord, 'commitSha' | 'builds'>,
  stage: string,
): { run: JourneyRun | null; reasons: string[] } {
  const own = (runs ?? []).filter((r) => r.journey === journey).sort((a, b) => b.at.localeCompare(a.at));
  const ofCommit = own.filter((r) => r.commitSha === rec.commitSha);
  if (ofCommit.length === 0)
    return { run: null, reasons: [`${journey} has no journey run of the release commit at ${stage}`] };
  const found = ofCommit.find((r) => whyNotCounting(r, rec.builds) === null);
  if (!found) {
    const newest = ofCommit[0] as JourneyRun;
    return {
      run: null,
      reasons: [`${journey}: the newest run at ${stage} does not count, ${whyNotCounting(newest, rec.builds)}`],
    };
  }
  return { run: found, reasons: [] };
}

/** What stops a counting run from meeting the rule: a failed journey blocks, anything else waits. */
function runReasons(journey: string, run: JourneyRun, stage: string): { blocked: string[]; waiting: string[] } {
  if (run.outcome === 'failed') return { blocked: [`${journey} failed at ${stage}`], waiting: [] };
  if (run.outcome !== 'passed') return { blocked: [], waiting: [`${journey} has no passing verdict at ${stage}`] };
  if (run.partial) return { blocked: [], waiting: [`${journey} run at ${stage} is partial`] };
  return { blocked: [], waiting: [] };
}

/** The requireJourneys rule for one stage (docs/journeys.md): what blocks and what only waits. Empty both means met. */
export function journeyRule(
  stage: string,
  required: readonly string[],
  rec: Pick<ReleaseRecord, 'commitSha' | 'builds'>,
  runs: readonly JourneyRun[] | undefined,
): { blocked: string[]; waiting: string[] } {
  const blocked: string[] = [];
  const waiting: string[] = [];
  for (const journey of required) {
    const counting = countingRun(runs, journey, rec, stage);
    if (!counting.run) waiting.push(...counting.reasons);
    else {
      const r = runReasons(journey, counting.run, stage);
      blocked.push(...r.blocked);
      waiting.push(...r.waiting);
    }
  }
  return { blocked, waiting };
}

/** GET /projects/{slug}/releases/{version}/journeys: the stages asked for (default: every stage reached). */
export function releaseJourneysAnswer(
  rec: ReleaseRecord,
  stages: readonly Stage[],
  ladder: ReturnType<typeof releaseOf>['ladder'],
  data: ReleaseJourneyData,
  only?: string,
): ReleaseJourneys {
  const reached = ladder.filter((s) => s.state === 'promoted').map((s) => s.stage);
  const names = only ? [only] : reached;
  const out: StageJourneys[] = names.map((name) => {
    const policy = stages.find((s) => s.name === name) as Stage;
    const runs = data[rec.version]?.[name];
    const required = policy.requireJourneys;
    const seen = [...new Set([...required, ...(runs ?? []).map((r) => r.journey)])].sort();
    const journeys: StageJourney[] = seen.map((journey) => {
      const counting = countingRun(runs, journey, rec, name);
      const rule = counting.run ? runReasons(journey, counting.run, name) : { blocked: [], waiting: [] };
      return {
        journey,
        required: required.includes(journey),
        run: counting.run,
        reasons: [...counting.reasons, ...rule.blocked, ...rule.waiting],
      };
    });
    const { blocked, waiting } = journeyRule(name, required, rec, runs);
    const reasons = [...blocked, ...waiting];
    return { stage: name, required: [...required], met: reasons.length === 0, journeys, reasons };
  });
  return { version: rec.version, stages: out };
}

/** The journey runs of the fixture releases, per stage: one release in each situation the rule can be in. */
export function releaseJourneyFixture(releases: readonly ReleaseRecord[]): ReleaseJourneyData {
  const rec = (version: string) => releases.find((r) => r.version === version) as ReleaseRecord;
  const digest = (r: ReleaseRecord, service: string) => r.builds.find((b) => b.service === service)?.digest ?? null;
  /** The checkout journey on a shared environment, on the digests of a release (or of another version). */
  const checkout = (
    r: ReleaseRecord,
    stage: string,
    runId: string,
    o: { paymentsOf?: ReleaseRecord; outcome?: JourneyRun['outcome']; fraud?: string | null; minutesAgo?: number } = {},
  ): JourneyRun => {
    const payments = o.paymentsOf ?? r;
    const failed = o.outcome === 'failed';
    return journeyRun({
      journey: 'checkout',
      runId,
      sealed: false,
      env: stage,
      commitSha: r.commitSha,
      at: at(o.minutesAgo ?? 120),
      verdict: failed ? 'fail' : 'pass',
      outcome: o.outcome ?? 'passed',
      partial: o.fraud === null,
      members: checkoutMembers({
        sealed: false,
        orders: digest(r, 'orders'),
        payments: digest(payments, 'payments'),
        ledger: LEDGER_DIGEST,
        fraud: o.fraud,
      }),
      edges: checkoutEdges(false).map((e) =>
        failed && e.to === 'ledger' ? { ...e, contract: 'breaking' as const } : e,
      ),
      notRun: ['refund after a cut connection @sealed'],
    });
  };
  const id = (n: number) => `9b1e0c00-0000-4000-8000-${String(100 + n).padStart(12, '0')}`;
  const data: ReleaseJourneyData = {};
  const r132 = rec('1.3.2');
  data['1.3.2'] = {
    sit: [checkout(r132, 'sit', id(1))],
    uat: [checkout(r132, 'uat', id(2))],
    production: [checkout(r132, 'production', id(3))],
  };
  const r140 = rec('1.4.0');
  data['1.4.0'] = { sit: [checkout(r140, 'sit', id(4))], uat: [checkout(r140, 'uat', id(5))] };
  const r141 = rec('1.4.1');
  // The journey failed on the release's own builds: a failed journey blocks.
  data['1.4.1'] = { sit: [checkout(r141, 'sit', id(6), { outcome: 'failed' })] };
  const r142 = rec('1.4.2');
  // A run of the release commit, but payments was another version when it ran: it does not count.
  data['1.4.2'] = { sit: [checkout(r142, 'sit', id(7), { paymentsOf: rec('1.4.1') })] };
  const rc2 = rec('1.5.0-rc2');
  // The pinned external member had no digest: the run is partial and does not count for a release.
  data['1.5.0-rc2'] = { sit: [checkout(rc2, 'sit', id(8), { fraud: null })] };
  return data;
}

/** The journeys a release reached: for a test that wants a stage with nothing at all. */
export const noJourneys = (stage: string): StageJourneys => ({
  stage,
  required: [],
  met: true,
  journeys: [],
  reasons: [],
});
