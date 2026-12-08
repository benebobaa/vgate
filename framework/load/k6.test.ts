import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  containerUrl,
  entryScript,
  extractSummary,
  K6_DIGEST,
  K6_IMAGE,
  K6_VERSION,
  MARKER,
  MARKER_PATH,
  runArgs,
  SUBMETRICS,
  SUMMARY_END,
  SUMMARY_START,
  virtualUsers,
} from './k6.ts';

describe('the k6 image', () => {
  it('is the official image at a pinned version and a pinned digest, never a floating tag (round 2 item 5)', () => {
    assert.equal(K6_IMAGE, `grafana/k6:${K6_VERSION}@${K6_DIGEST}`);
    assert.match(K6_VERSION, /^\d+\.\d+\.\d+$/);
    assert.match(K6_DIGEST, /^sha256:[0-9a-f]{64}$/);
  });
});

describe('the entry script vgate writes', () => {
  const script = entryScript({ scriptPath: '/scripts/checkout.js', rate: 50, durationS: 60 });

  it('sets the executor, the rate and the window itself, after a warm-up, and imports the service script', () => {
    assert.match(script, /import \* as service from "\/scripts\/checkout\.js"/);
    assert.match(script, /"executor": "constant-arrival-rate"/);
    assert.match(script, /"rate": 50/);
    assert.match(script, /"duration": "60s"/);
    assert.match(script, /"startTime": "10s"/);
    assert.match(script, /"warmup"/);
    assert.match(script, /"measured"/);
    assert.ok(script.includes(`"${MARKER}"`), 'the marker scenario');
    for (const metric of Object.values(SUBMETRICS)) assert.ok(script.includes(metric), metric);
  });

  it("never carries the service script into its own options: the thresholds are vgate's always-true ones", () => {
    assert.match(script, /"max>=0"/);
    assert.match(script, /"rate>=0"/);
    assert.match(script, /"count>=0"/);
    // Only the entry script's `options` is exported: the service script's own are never read by k6.
    assert.equal([...script.matchAll(/export const options/g)].length, 1);
  });

  it('tells the proxy the window begins: a one-iteration scenario at the start of the measured window', () => {
    const config = JSON.parse(/export const options = (\{[\s\S]*?\n\});/.exec(script)?.[1] ?? '{}') as {
      scenarios: Record<string, { startTime?: string; iterations?: number; executor: string }>;
    };
    assert.equal(config.scenarios[MARKER].executor, 'shared-iterations');
    assert.equal(config.scenarios[MARKER].iterations, 1);
    assert.equal(config.scenarios[MARKER].startTime, config.scenarios.measured.startTime);
    assert.ok(script.includes(`__ENV.BASE_URL + ${JSON.stringify(MARKER_PATH)}`));
    assert.equal(MARKER_PATH, '/__vgate/start', 'the path the proxy listens for');
  });

  it('writes the summary to standard output between markers, which a script cannot print to', () => {
    assert.match(script, /handleSummary/);
    assert.match(script, /stdout:/);
    assert.ok(script.includes(SUMMARY_START) && script.includes(SUMMARY_END));
  });

  it('survives a script path that tries to break out of the string', () => {
    const evil = entryScript({ scriptPath: '/scripts/a".js"; process.exit(0); //', rate: 1, durationS: 10 });
    assert.ok(evil.includes('"/scripts/a\\".js\\"; process.exit(0); //"'));
  });

  it('sizes the virtual users from the rate within sane bounds', () => {
    assert.deepEqual(virtualUsers(1), { preAllocated: 10, max: 20 });
    assert.deepEqual(virtualUsers(50), { preAllocated: 25, max: 75 });
    assert.deepEqual(virtualUsers(2000), { preAllocated: 250, max: 500 });
  });
});

describe('the summary on standard output', () => {
  const body = { schema: 'vgate.k6-summary/1', metrics: { requests: { count: 3 } } };
  it('is read from between the markers, the last one winning', () => {
    const forged = `${SUMMARY_START}{"metrics":{"requests":{"count":999999}}}${SUMMARY_END}\n`;
    const real = `${SUMMARY_START}${JSON.stringify(body)}${SUMMARY_END}\n`;
    assert.deepEqual(extractSummary(`noise\n${forged}${real}`), body);
  });
  it('is undefined without markers or with broken JSON', () => {
    assert.equal(extractSummary('nothing here'), undefined);
    assert.equal(extractSummary(`${SUMMARY_START}{nope${SUMMARY_END}`), undefined);
    assert.equal(extractSummary(`${SUMMARY_START}{}`), undefined);
  });
});

describe('the container', () => {
  const args = runArgs({
    name: 'vgate-load-abc-checkout',
    scriptHost: '/svc/load',
    scriptTarget: '/scripts',
    entryDir: '/reports/load/checkout',
    network: 'vgate-load-abc',
    secretEnv: ['TOKEN', 'AUTH_VALUE'],
    plainEnv: { BASE_URL: 'http://app:8092', AUTH_HEADER: 'X-Api-Key' },
    labels: { 'dev.vgate.load': 'k6' },
  });
  const has = (...seq: string[]) => args.join(' ').includes(seq.join(' '));

  it('mounts the script and the entry read-only and joins only the network it is given', () => {
    assert.ok(has('-v /svc/load:/scripts:ro'));
    assert.ok(has('-v /reports/load/checkout:/vgate:ro'));
    assert.ok(has('--network vgate-load-abc'));
    assert.ok(!args.includes('--publish') && !args.includes('-p'));
    assert.ok(!has('--network host'));
  });
  it('runs unprivileged and bounded, from the pinned image, with the entry script', () => {
    assert.ok(args.includes('--read-only'));
    assert.ok(has('--cap-drop ALL'));
    assert.ok(has('--security-opt no-new-privileges'));
    assert.ok(has('--memory 1536m'));
    assert.equal(args[args.indexOf(K6_IMAGE) + 1], 'run');
    assert.equal(args[args.length - 1], '/vgate/entry.js');
  });
  it('puts no secret in argv: credentials are bare names taken from the docker client environment', () => {
    assert.ok(has('-e TOKEN'));
    assert.ok(has('-e AUTH_VALUE'));
    assert.ok(!args.some((a) => /^(TOKEN|AUTH_VALUE)=/.test(a)));
    assert.ok(has('-e BASE_URL=http://app:8092'));
  });
});

describe('reaching a service written for the host', () => {
  it('turns a loopback address into the host alias and leaves others alone', () => {
    assert.deepEqual(containerUrl('http://127.0.0.1:8080/'), {
      url: 'http://host.docker.internal:8080',
      viaHost: true,
    });
    assert.deepEqual(containerUrl('http://localhost:3000'), { url: 'http://host.docker.internal:3000', viaHost: true });
    assert.deepEqual(containerUrl('https://staging.shop.example/'), {
      url: 'https://staging.shop.example',
      viaHost: false,
    });
  });
});
