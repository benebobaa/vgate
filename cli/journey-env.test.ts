import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { JourneyConfig } from '../framework/journey/config.ts';
import type { JourneyEnvState } from '../framework/journey/env.ts';
import type { ProjectConfig } from '../framework/project.ts';
import { journeyDownCommand, journeyStatusCommand, journeyUpCommand } from './journey-env.ts';
import { EXIT } from './output.ts';

const PROJECT: ProjectConfig = {
  root: '/repo',
  servicesDir: '/repo/services',
  reportsDir: '/repo/reports',
  servicesDirName: 'services',
  declared: true,
  policy: { autoMerge: 'none' },
};

const STATE: JourneyEnvState = {
  schema: 'vgate.journey-env/1',
  journey: 'checkout',
  runId: 'abc123',
  project: 'vgate-journey_checkout_abc123',
  composeFile: '/repo/reports/env/journey-checkout/compose.yaml',
  edgeApi: 'http://127.0.0.1:42001',
  edges: [{ from: 'orders', dependency: 'payments', to: 'payments', proxy: 'orders-payments' }],
  members: {
    orders: {
      image: 'vgate/orders-11111111-app:aaaa',
      digest: null,
      external: { app: { url: 'http://127.0.0.1:42010', port: '42010' } },
    },
    payments: {
      image: 'vgate/payments-11111111-app:bbbb',
      digest: null,
      external: { app: { url: 'http://127.0.0.1:42020', port: '42020' } },
    },
  },
  startedAt: '2026-12-07T00:00:00.000Z',
};

const JOURNEY = { name: 'checkout' } as JourneyConfig;

describe('cli/journey-env', () => {
  it('journeyUpCommand returns EXIT.ok with members, edges, edgeApi and next commands', async () => {
    const res = await journeyUpCommand(PROJECT, 'checkout', {
      live: false,
      ops: {
        readJourney: () => JOURNEY,
        up: () => Promise.resolve(STATE),
      },
    });
    assert.equal(res.command, 'up');
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, EXIT.ok);
    assert.match(res.summary, /sealed journey environment vgate-journey_checkout_abc123 up/);
    assert.deepEqual(res.next, ['vgate gate --journey checkout', 'vgate down --journey checkout']);
    const data = res.data as Record<string, unknown>;
    assert.equal(data.project, STATE.project);
    assert.equal(data.edgeApi, STATE.edgeApi);
    assert.deepEqual(data.members, STATE.members);
    assert.deepEqual(data.edges, STATE.edges);
  });

  it('journeyUpCommand returns EXIT.notReady with error tail when startup or config fails', async () => {
    const res = await journeyUpCommand(PROJECT, 'checkout', {
      live: false,
      ops: {
        readJourney: () => {
          throw new Error('journey checkout: 1 problem(s)\n  members.orders: missing environment');
        },
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, EXIT.notReady);
    assert.match(res.summary, /checkout: up failed: journey checkout/);
    assert.ok(Array.isArray(res.text) && res.text.length > 0);
  });

  it('journeyDownCommand reports whether a journey environment was removed', async () => {
    const removed = await journeyDownCommand(PROJECT, 'checkout', {
      live: false,
      ops: { down: () => Promise.resolve(true) },
    });
    assert.equal(removed.command, 'down');
    assert.equal(removed.ok, true);
    assert.equal(removed.exitCode, EXIT.ok);
    assert.match(removed.summary, /removed/);
    assert.deepEqual(removed.data, { journey: 'checkout', action: 'down', removed: true });

    const none = await journeyDownCommand(PROJECT, 'checkout', {
      live: false,
      ops: { down: () => Promise.resolve(false) },
    });
    assert.equal(none.ok, true);
    assert.match(none.summary, /no journey environment of this project was running/);
    assert.deepEqual(none.data, { journey: 'checkout', action: 'down', removed: false });
  });

  it('journeyStatusCommand reports UP with members/edges/edgeApi, and DOWN with up hint', async () => {
    const up = await journeyStatusCommand(PROJECT, 'checkout', {
      ops: {
        status: () =>
          Promise.resolve({
            up: true,
            project: STATE.project,
            containers: [
              { service: 'orders-app', state: 'running' },
              { service: 'payments-app', state: 'running' },
            ],
          }),
        readState: () => STATE,
      },
    });
    assert.equal(up.command, 'status');
    assert.equal(up.ok, true);
    assert.equal(up.exitCode, EXIT.ok);
    assert.match(up.summary, /UP \(vgate-journey_checkout_abc123\)/);
    assert.deepEqual(up.next, []);
    const upData = up.data as Record<string, unknown>;
    assert.equal(upData.edgeApi, STATE.edgeApi);
    assert.deepEqual(upData.members, STATE.members);
    assert.deepEqual(upData.edges, STATE.edges);

    const down = await journeyStatusCommand(PROJECT, 'checkout', {
      ops: {
        status: () => Promise.resolve({ up: false, containers: [] }),
        readState: () => undefined,
      },
    });
    assert.equal(down.ok, true);
    assert.equal(down.exitCode, EXIT.ok);
    assert.equal(down.summary, 'checkout: DOWN');
    assert.deepEqual(down.next, ['vgate up --journey checkout']);
    const downData = down.data as Record<string, unknown>;
    assert.equal(downData.edgeApi, null);
    assert.deepEqual(downData.members, {});
    assert.deepEqual(downData.edges, []);
  });
});
