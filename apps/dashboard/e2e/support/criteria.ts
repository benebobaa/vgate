/**
 * The mock server's acceptance criteria (docs/criteria.md, apps/server/openapi.yaml tag `criteria`): invented example
 * data for the fictional Toko Kopi, and a copy of the `requireCriteria` rule computed from it the way the server
 * computes it from signed gate runs and approved manual runs:
 *
 * - for every service of the release, the newest completed gate run at the stage on the service's release digest must
 *   carry criteria, and every accepted criterion in it must be `passed` or `manual`;
 * - every `manual` criterion needs a completed manual run at that stage, on that digest, naming it, whose latest
 *   approval is by someone other than its uploader with no rejection (`ManualEvidence.approved`);
 * - no gate run, no criteria, or a failing criterion never counts as met. A failed criterion blocks; missing evidence
 *   only waits.
 *
 * States come from the shared `expectedState` (the CLI's rule): the mock, like the server, never invents one.
 */
import { CRITERION_ID, expectedState, summarize, type StoryResult } from '../../../../packages/schema/criteria.ts';
import type {
  BuildRef,
  CriteriaStory,
  Criterion,
  CriterionTest,
  ManualEvidence,
  ProjectCriteria,
  ReleaseCriteria,
  ServiceCriteria,
  Stage,
  StageCriteria,
} from '../../src/api/types.ts';
import { CI_RUN_ID, RUN_IDS, type ReleaseRecord } from './fixtures.ts';
import type { releaseOf } from './releases.ts';

/** release version -> stage -> service -> the gate run's criteria. */
export type ReleaseCriteriaData = Record<string, Record<string, Record<string, ServiceCriteria>>>;

const at = (minutesAgo: number) => new Date(Date.parse('2026-11-27T09:30:00Z') - minutesAgo * 60_000).toISOString();

const test = (
  id: string,
  title: string,
  outcome: CriterionTest['outcome'] = 'passed',
  file = 'tests/checkout.spec.ts',
) => ({
  title: `[${id}] ${title}`,
  file,
  outcome,
});

interface CriterionSpec {
  status?: Criterion['status'];
  verifiedBy?: Criterion['verifiedBy'];
  reason?: string;
  priority?: 'high' | 'medium' | 'low';
  given: string;
  when: string;
  then: string;
  tests?: CriterionTest[];
  manualEvidence?: ManualEvidence[];
  /** Forces a state the tests do not imply: a server that contradicts itself. */
  state?: Criterion['state'];
}

export function criterion(id: string, spec: CriterionSpec): Criterion {
  const status = spec.status ?? 'accepted';
  const verifiedBy = spec.verifiedBy ?? 'auto';
  const tests = spec.tests ?? [];
  return {
    id,
    status,
    verifiedBy,
    reason: spec.reason ?? null,
    given: spec.given,
    when: spec.when,
    then: spec.then,
    priority: spec.priority ?? null,
    state:
      spec.state ??
      expectedState(
        status,
        verifiedBy,
        tests.map((t) => ({ ...t, file: t.file ?? null })),
      ),
    tests,
    ...(spec.manualEvidence ? { manualEvidence: spec.manualEvidence } : {}),
  };
}

export const HOSTILE_THEN = 'the order shows <img src=x onerror="document.title=1"> and\nthe cart is empty (line two)';
export const LONG_WHEN =
  'the customer pays with a card whose number is 4111111111111111 and then waits ' +
  'averyveryveryveryveryveryveryveryveryveryveryveryveryveryveryveryverylongunbrokenwordthatmustwrapnotscroll';

export interface OrdersOptions {
  refundFails?: boolean;
  checkout3Untested?: boolean;
  manualEvidence?: ManualEvidence[];
  extras?: boolean;
}

/** The orders service's stories. `extras` adds the draft and retired criteria the project view lists. */
export function ordersStories(o: OrdersOptions = {}): CriteriaStory[] {
  const checkout: Criterion[] = [
    criterion('CHECKOUT-AC1', {
      priority: 'high',
      given: 'a signed-in customer with 2 items in the cart',
      when: LONG_WHEN,
      then: 'an order is created with status paid and the cart is empty',
      tests: [test('CHECKOUT-AC1', 'paying a cart creates an order')],
    }),
    criterion('CHECKOUT-AC2', {
      verifiedBy: 'manual',
      reason: 'needs a physical 3-D Secure device until M8',
      priority: 'medium',
      given: 'a customer whose card asks for 3-D Secure',
      when: 'the customer approves the challenge on their phone',
      then: 'the order is paid',
      ...(o.manualEvidence ? { manualEvidence: o.manualEvidence } : {}),
    }),
    criterion('CHECKOUT-AC3', {
      // A phone number at the start of a text is ordinary; a spreadsheet would still read the plus as a formula.
      given: '+62 811 5550 100 holds a coupon for 10 percent',
      when: 'the customer pays',
      then: 'the total is reduced by 10 percent',
      tests: o.checkout3Untested
        ? [test('CHECKOUT-AC3', 'a coupon reduces the total', 'skipped')]
        : [test('CHECKOUT-AC3', 'a coupon reduces the total')],
    }),
    ...(o.extras
      ? [
          criterion('CHECKOUT-AC4', {
            status: 'draft',
            given: 'a customer pays twice by mistake',
            when: 'the second payment arrives',
            then: 'the second payment is refused',
            tests: [test('CHECKOUT-AC4', 'a double payment is refused')],
          }),
        ]
      : []),
  ];
  const refund: Criterion[] = [
    criterion('REFUND-AC1', {
      priority: 'high',
      given: 'a paid order of 2 items',
      when: 'the customer asks for a refund within 7 days',
      then: HOSTILE_THEN,
      tests: [
        test('REFUND-AC1', 'a refund returns the total', o.refundFails ? 'failed' : 'passed', 'tests/refund.spec.ts'),
        ...(o.refundFails
          ? [test('REFUND-AC1', 'a refund shows on the receipt', 'passed', 'tests/refund.spec.ts')]
          : []),
      ],
    }),
    ...(o.extras
      ? [
          criterion('REFUND-AC2', {
            status: 'retired',
            given: 'a refund by bank transfer',
            when: 'the customer asks for it',
            then: 'it is paid in 3 days',
          }),
        ]
      : []),
  ];
  return [
    {
      story: 'CHECKOUT',
      title: 'Customers can pay for their cart',
      ticket: 'SHOP-412',
      url: 'https://tracker.tokokopi.example/browse/SHOP-412',
      file: 'regression/orders/criteria/CHECKOUT.yaml',
      criteria: checkout,
    },
    {
      story: 'REFUND',
      title: 'Customers can get their money back',
      ticket: 'SHOP-455',
      // A link a person typed into a criteria file: not http(s), so the page must show the ticket as text only.
      url: 'javascript:alert(1)',
      file: 'regression/orders/criteria/REFUND.yaml',
      criteria: refund,
    },
  ];
}

export function paymentsStories(o: { manualEvidence?: ManualEvidence[] } = {}): CriteriaStory[] {
  return [
    {
      story: 'PAYMENT',
      title: 'Payments are settled once',
      ticket: 'SHOP-501',
      url: 'https://tracker.tokokopi.example/browse/SHOP-501',
      file: 'regression/payments/criteria/PAYMENT.yaml',
      criteria: [
        criterion('PAYMENT-AC1', {
          given: 'a payment of Rp 45.000 is authorised',
          when: 'the bank confirms it',
          then: 'the payment is settled exactly once',
          tests: [test('PAYMENT-AC1', 'a confirmed payment settles once', 'passed', 'tests/payments.spec.ts')],
        }),
        criterion('PAYMENT-AC2', {
          verifiedBy: 'manual',
          reason: 'the bank sandbox has no 3-D Secure',
          given: 'a payment by e-wallet',
          when: 'the customer approves it in the e-wallet app',
          then: 'the payment is settled',
          ...(o.manualEvidence ? { manualEvidence: o.manualEvidence } : {}),
        }),
      ],
    },
  ];
}

const asResults = (stories: CriteriaStory[]): StoryResult[] =>
  stories.map((s) => ({
    story: s.story,
    title: s.title,
    ticket: s.ticket ?? null,
    url: s.url ?? null,
    file: s.file ?? '',
    criteria: s.criteria.map((c) => ({
      id: c.id,
      status: c.status,
      verifiedBy: c.verifiedBy,
      reason: c.reason ?? null,
      given: c.given,
      when: c.when,
      then: c.then,
      priority: c.priority ?? null,
      state: c.state,
      tests: c.tests.map((t) => ({ title: t.title, file: t.file ?? null, outcome: t.outcome })),
    })),
  }));

export const summaryOf = (stories: CriteriaStory[]) => summarize(asResults(stories));

export function service(
  name: string,
  stories: CriteriaStory[],
  where: { runId: string | null; commitSha: string | null; digest?: string | null; minutesAgo?: number },
  unknown: ServiceCriteria['unknown'] = [],
): ServiceCriteria {
  return {
    service: name,
    runId: where.runId,
    commitSha: where.commitSha,
    ...(where.digest ? { digest: where.digest } : {}),
    at: where.runId ? at(where.minutesAgo ?? 60) : null,
    summary: summaryOf(stories),
    stories,
    unknown,
  };
}

const SHA = 'c0ffee1234567890c0ffee1234567890c0ffee12';

/** What GET /projects/{slug}/criteria answers for branch `main`: a failing, an untested and a manual criterion. */
export function projectCriteria(branch: string, only?: string): ProjectCriteria {
  const all: ServiceCriteria[] =
    branch === 'main'
      ? [
          service(
            'orders',
            ordersStories({ refundFails: true, checkout3Untested: true, extras: true }),
            { runId: RUN_IDS.pr330orders, commitSha: SHA },
            [{ id: 'CHECKOUT-AC9', test: '[CHECKOUT-AC9] a typo in a tag' }],
          ),
          service('payments', paymentsStories(), { runId: RUN_IDS.pr330payments, commitSha: SHA }),
          // Its newest gate run carries no criteria: listed, with nothing to count.
          service('storefront', [], { runId: RUN_IDS.storefront, commitSha: SHA }),
        ]
      : [];
  const services = only ? all.filter((s) => s.service === only) : all;
  return { branch, services, totals: sum(services) };
}

export function sum(services: readonly ServiceCriteria[]): ServiceCriteria['summary'] {
  const total = { accepted: 0, passed: 0, failed: 0, untested: 0, manual: 0, draft: 0, retired: 0 };
  for (const s of services) for (const k of Object.keys(total) as Array<keyof typeof total>) total[k] += s.summary[k];
  return total;
}

const approved = (uploader: string, by: string): ManualEvidence => ({
  runId: RUN_IDS.manual,
  uploadedBy: uploader,
  approved: true,
  approvedBy: by,
  at: at(90),
});
const waiting = (uploader: string): ManualEvidence => ({
  runId: RUN_IDS.manual,
  uploadedBy: uploader,
  approved: false,
  approvedBy: null,
  at: at(80),
});

/** The criteria of the fixture releases, per stage, service and gate run. */
export function releaseCriteriaFixture(releases: readonly ReleaseRecord[]): ReleaseCriteriaData {
  const data: ReleaseCriteriaData = {};
  const rec = (version: string) => releases.find((r) => r.version === version) as ReleaseRecord;
  const run = (
    r: ReleaseRecord,
    name: string,
    stories: CriteriaStory[],
    runId: string | null,
    unknown: ServiceCriteria['unknown'] = [],
  ) =>
    service(
      name,
      stories,
      { runId, commitSha: r.commitSha, digest: r.builds.find((b) => b.service === name)?.digest ?? null },
      unknown,
    );
  const good = (r: ReleaseRecord, evidence: { orders: ManualEvidence[]; payments: ManualEvidence[] }) => ({
    orders: run(r, 'orders', ordersStories({ manualEvidence: evidence.orders }), CI_RUN_ID),
    payments: run(r, 'payments', paymentsStories({ manualEvidence: evidence.payments }), RUN_IDS.pr330payments),
  });
  const r132 = rec('1.3.2');
  const ok = {
    orders: [approved('Agus Pratama', 'Dewi Lestari')],
    payments: [approved('Agus Pratama', 'Dewi Lestari')],
  };
  data['1.3.2'] = { sit: good(r132, ok), uat: good(r132, ok), production: good(r132, ok) };
  const r140 = rec('1.4.0');
  data['1.4.0'] = {
    sit: good(r140, ok),
    // payments' manual run is uploaded but nobody else approved it yet.
    uat: good(r140, { orders: ok.orders, payments: [waiting('Agus Pratama')] }),
  };
  const r142 = rec('1.4.2');
  data['1.4.2'] = {
    sit: {
      orders: run(
        r142,
        'orders',
        ordersStories({ refundFails: true, checkout3Untested: true, manualEvidence: [] }),
        CI_RUN_ID,
      ),
      payments: run(r142, 'payments', paymentsStories({ manualEvidence: ok.payments }), RUN_IDS.pr330payments),
    },
  };
  return data;
}

/** One service at a stage when no gate run qualifies: nothing to show, which is never "nothing to prove". */
export function missingService(build: BuildRef): ServiceCriteria {
  return service(build.service, [], { runId: null, commitSha: null, digest: build.digest });
}

/**
 * The requireCriteria rule for one stage (docs/criteria.md): what blocks (a criterion failed) and what only waits
 * (missing evidence). Empty both means met.
 */
export function criteriaRule(
  stage: string,
  builds: readonly BuildRef[],
  records: Record<string, ServiceCriteria> | undefined,
): { blocked: string[]; waiting: string[] } {
  const blocked: string[] = [];
  const waiting: string[] = [];
  for (const b of builds) {
    const rec = records?.[b.service];
    if (!rec || !rec.runId || rec.digest !== b.digest) {
      waiting.push(`${b.service} has no completed gate run on its build at ${stage}`);
      continue;
    }
    if (rec.stories.length === 0) {
      waiting.push(`${b.service} has no criteria.json at ${stage}`);
      continue;
    }
    for (const story of rec.stories)
      for (const c of story.criteria) {
        if (c.status !== 'accepted') continue;
        if (c.state === 'failed') blocked.push(`${b.service} ${c.id} failed at ${stage}`);
        else if (c.state === 'untested') waiting.push(`${b.service} ${c.id} has no passing test at ${stage}`);
        else if (c.state === 'manual' && !c.manualEvidence?.some((e) => e.approved))
          waiting.push(`${b.service} ${c.id} (manual) has no approved manual evidence at ${stage}`);
      }
  }
  return { blocked, waiting };
}

/** GET /projects/{slug}/releases/{version}/criteria: the stages asked for (default: every stage reached). */
export function releaseCriteriaAnswer(
  rec: ReleaseRecord,
  stages: readonly Stage[],
  ladder: ReturnType<typeof releaseOf>['ladder'],
  data: ReleaseCriteriaData,
  only?: string,
): ReleaseCriteria {
  const reached = ladder.filter((s) => s.state === 'promoted').map((s) => s.stage);
  const names = only ? [only] : reached;
  const out: StageCriteria[] = names.map((name) => {
    const policy = stages.find((s) => s.name === name) as Stage;
    const records = data[rec.version]?.[name];
    const services = rec.builds.map((b) => records?.[b.service] ?? missingService(b));
    const { blocked, waiting } = criteriaRule(name, rec.builds, records);
    const reasons = [...blocked, ...waiting];
    return { stage: name, required: policy.requireCriteria === true, met: reasons.length === 0, services, reasons };
  });
  return { version: rec.version, stages: out };
}

/** The contract's rule for `criteria` in a manual bundle's manifest; null when it is fine. */
export function manifestCriteriaProblem(manifest: { kind?: unknown; criteria?: unknown }): string | null {
  if (manifest.criteria === undefined) return null;
  if (manifest.kind !== 'manual') return 'criteria is only for manual bundles';
  const list = manifest.criteria;
  if (!Array.isArray(list) || list.length === 0 || list.length > 200)
    return 'criteria must list 1 to 200 criterion ids';
  if (list.some((id) => typeof id !== 'string' || !CRITERION_ID.test(id)))
    return 'criteria must hold criterion ids (<STORY>-AC<n>)';
  if (new Set(list).size !== list.length) return 'criteria must not repeat an id';
  return null;
}
