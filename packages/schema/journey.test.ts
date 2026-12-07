import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUNDLE_SCHEMA, validateManifest, type BundleManifest } from './bundle.ts';
import {
  isPartial,
  journeyMismatch,
  manifestJourney,
  validateJourneyBlock,
  type JourneyVerdictBlock,
} from './journey.ts';

const DIGEST = `sha256:${'d'.repeat(64)}`;

function block(over: Partial<JourneyVerdictBlock> = {}): JourneyVerdictBlock {
  return {
    name: 'checkout',
    env: 'local',
    sealed: true,
    members: [
      { name: 'orders', service: 'orders', image: 'vgate/orders-app:3f9a1c', digest: null },
      { name: 'fraud', service: null, image: `registry.example/fraud@${DIGEST}`, digest: DIGEST },
    ],
    edges: [{ from: 'orders', dependency: 'fraud', to: 'fraud', contract: 'compatible', bytes: 1200 }],
    notRun: [],
    ...over,
  };
}

function manifest(over: Partial<BundleManifest> = {}): BundleManifest {
  return {
    schema: BUNDLE_SCHEMA,
    id: '0f8fad5b-d9cb-469f-a165-70867728950e',
    project: 'example-shop',
    service: 'checkout',
    stage: 'pr',
    kind: 'journey',
    title: 'journey checkout/local',
    outcome: 'passed',
    verdict: 'pass',
    summary: 'JOURNEY PASSED checkout/local',
    commit: { sha: '3e895a6f00c1', branch: 'feat/x', dirty: false },
    journey: manifestJourney(block()),
    startedAt: '2026-12-07T10:00:00.000Z',
    finishedAt: '2026-12-07T10:01:00.000Z',
    vgateVersion: 'dev',
    documents: [],
    artifacts: [],
    ...over,
  };
}

describe('journey verdict block', () => {
  it('accepts a sealed and a shared run', () => {
    assert.deepEqual(validateJourneyBlock(block()), []);
    const shared = block({
      env: 'sit',
      sealed: false,
      members: [
        { name: 'orders', service: 'orders', image: null, digest: DIGEST },
        { name: 'payments', service: 'payments', image: null, digest: null },
      ],
      edges: [{ from: 'orders', dependency: 'payments', to: 'payments', contract: 'compatible', bytes: null }],
      notRun: ['refund after a cut connection @sealed'],
    });
    assert.deepEqual(validateJourneyBlock(shared), []);
    assert.equal(isPartial(shared), true, 'a member without a digest on a shared environment is partial');
    assert.equal(isPartial(block()), false, 'a sealed run is never partial for a local build');
  });

  it('refuses what would let a run claim more than it ran', () => {
    const problems = (b: unknown) => validateJourneyBlock(b).join('\n');
    assert.match(problems(block({ notRun: ['x @sealed'] })), /sealed journey run runs every test/);
    assert.match(problems(block({ env: 'sit' })), /sealed journey run has env local/);
    assert.match(
      problems(block({ edges: [{ from: 'orders', dependency: 'x', to: 'ghost', contract: 'compatible', bytes: 1 }] })),
      /to must name a member/,
    );
    assert.match(
      problems({
        ...block({ sealed: false, env: 'sit' }),
        edges: [{ from: 'orders', dependency: 'fraud', to: 'fraud', contract: 'compatible', bytes: 5 }],
      }),
      /bytes is null on a shared environment/,
    );
    assert.match(problems(block({ members: [block().members[0]] })), /2 to 30 members/);
    assert.match(problems(block({ members: [block().members[0], { ...block().members[0] }] })), /appears twice/);
    assert.match(
      problems(block({ members: [block().members[0], { ...block().members[1], digest: 'sha256:abc' }] })),
      /digest must be sha256/,
    );
    assert.match(
      problems(block({ edges: [{ ...block().edges[0], contract: 'fine' as never }] })),
      /contract is not valid/,
    );
  });

  it('matches a manifest only to the verdict it came from', () => {
    const b = block();
    assert.equal(journeyMismatch(manifestJourney(b), b), null);
    const swapped = manifestJourney(b);
    swapped.members[1] = { ...swapped.members[1], digest: `sha256:${'e'.repeat(64)}` };
    assert.match(journeyMismatch(swapped, b) ?? '', /members do not match/);
    assert.match(journeyMismatch({ ...manifestJourney(b), env: 'sit' }, b) ?? '', /env does not match/);
  });
});

describe('bundle manifest: kind journey', () => {
  it('accepts a journey bundle whose service is the journey', () => {
    assert.deepEqual(validateManifest(manifest()), []);
  });

  it('requires the journey block on a journey bundle and refuses it elsewhere', () => {
    const { journey: _drop, ...without } = manifest();
    assert.match(validateManifest(without).join('\n'), /journey bundle needs journey/);
    assert.match(validateManifest(manifest({ kind: 'gate' })).join('\n'), /journey is only for journey bundles/);
    assert.match(validateManifest(manifest({ service: 'orders' })).join('\n'), /service must be the journey name/);
    const extra = manifest();
    (extra.journey as unknown as Record<string, unknown>).edges = [];
    assert.match(validateManifest(extra).join('\n'), /journey.edges is not a known field/);
    const local = manifest();
    local.journey!.members[0] = { ...local.journey!.members[0], digest: 'sha512:abc' };
    assert.match(validateManifest(local).join('\n'), /digest must be sha256/);
  });
});
