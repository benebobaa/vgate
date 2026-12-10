import { resolve } from 'node:path';
import { test as base, expect } from '@playwright/test';
import { Auth } from './auth/auth.ts';
import { keycloakOf, type Keycloak } from './auth/keycloak.ts';
import { loadService, reportsDir, type ServiceConfig } from './config.ts';
import { newRunId, uniqueFactory } from './data/unique.ts';
import { Db } from './db/postgres.ts';
import { ComposeFaults } from './faults/compose.ts';
import { ApiClient, CallRecorder, type DataPath } from './http/client.ts';
import { guardRequest, installRawGuard, unguarded } from './http/write-guard.ts';
import { loadContract, type OpenApiContract } from './http/openapi.ts';
import { DEFAULT_LOGS } from './logs/config.ts';
import { newTraceId } from './logs/lines.ts';
import { activeLogsDir, seededUserSecrets } from './logs/known.ts';
import { Logs } from './logs/logs.ts';
import { recordTestWindow } from './logs/trace.ts';
import { annotationFor, loadRegistry, lookup, today, type KnownFailure } from './known-failures.ts';
import { appendWorkLine, WORK_FEED_ENV, workFeedFile, WorkMeter } from './resources/work.ts';

export interface FrameworkTestFixtures<P, D extends DataPath = undefined> {
  /** The service under test; every response is held to the contract. */
  api: ApiClient<P, D>;
  /**
   * What the service logged for this test, and what it must never log (docs/logs.md). The test's lines are the ones
   * that carry its trace id, which `api` sends on every call.
   */
  logs: Logs;
  /** This test's W3C trace id (32 hex digits): the `api` client sends it in `traceparent` on every call. */
  traceId: string;
  /**
   * Automatic: a test the service's known-failures registry names is expected to fail, so it fails the run when it
   * passes (the fix landed: remove the entry). Tests never mark themselves; see docs/known-failures.md.
   */
  knownFailure: void;
  /**
   * Automatic, and only inside `vgate resources` (VGATE_WORK_FEED=1, one worker): snapshots the work the service's
   * databases and stubbed dependencies did around the test and appends it to the work feed, so the run can attribute
   * statements and calls to the operation or test that made them (docs/resources.md). Does nothing otherwise.
   */
  workFeed: void;
}

export interface FrameworkWorkerFixtures {
  svc: ServiceConfig;
  contract: OpenApiContract;
  /** The request headers of each identity (Keycloak password users, static tokens or API keys, anonymous). */
  auth: Auth;
  /**
   * Keycloak: tokens and, in disposable environments, throwaway users (deleted when the worker ends). Only for
   * environments with `keycloak`; a test that uses it elsewhere fails with that reason.
   */
  kc: Keycloak;
  /** The service's database, for asserting rows written or not written. */
  db: Db;
  /** Dependency failures (pause/unpause a compose service). */
  faults: ComposeFaults;
  /** Run-unique identifiers for test data. */
  unique: (prefix: string) => string;
  /** The service's known-failures registry (services/<svc>/known-failures.yaml), validated by global setup. */
  knownFailures: KnownFailure[];
  /** The work counters of a resources run (see `workFeed`); undefined everywhere else. */
  workMeter: WorkMeter | undefined;
}

/**
 * In a non-disposable environment, a test's own `fetch` or node:http(s) request is held to the write guard too: judged
 * by its path when it goes to the base URL, refused when it writes anywhere else (docs/after-deploy.md). On from the
 * moment a spec imports the framework, not from a fixture: a spec's module scope runs first, in the runner too when it
 * lists the tests. A service that does not load here fails in the `svc` fixture, with its reason.
 */
try {
  const svc = loadService();
  installRawGuard(svc.env, { baseUrl: svc.env.baseUrl }, svc.schemathesis);
} catch {
  // reported by the svc fixture
}

/**
 * The framework's Playwright `test`, typed by a service's generated `paths`. A service extends it with its own
 * fixtures (personas, data builders) in services/<name>/support/fixtures.ts.
 */
export function createTest<P, D extends DataPath = undefined>() {
  return base.extend<FrameworkTestFixtures<P, D>, FrameworkWorkerFixtures>({
    svc: [
      async ({}, use) => {
        await use(loadService());
      },
      { scope: 'worker' },
    ],
    contract: [
      async ({ svc }, use) => {
        await use(loadContract(svc));
      },
      { scope: 'worker' },
    ],
    auth: [
      async ({ svc }, use) => {
        await use(new Auth(svc.env));
      },
      { scope: 'worker' },
    ],
    kc: [
      async ({ svc }, use) => {
        if (!svc.env.keycloak) throw new Error(`Environment ${svc.env.name} of ${svc.name} has no keycloak configured`);
        const kc = keycloakOf({ ...svc.env, keycloak: svc.env.keycloak });
        await use(kc);
        await kc.cleanup();
      },
      { scope: 'worker' },
    ],
    db: [
      async ({ svc }, use) => {
        if (!svc.env.db) throw new Error(`Environment ${svc.env.name} of ${svc.name} has no db configured`);
        // A shared environment's database is read, never written: its sessions are read-only.
        const db = new Db(svc.env.db, { readOnly: !svc.env.disposable });
        await use(db);
        await db.close();
      },
      { scope: 'worker' },
    ],
    faults: [
      async ({ svc }, use) => {
        await use(new ComposeFaults(svc.env.compose));
      },
      { scope: 'worker' },
    ],
    unique: [
      async ({}, use, workerInfo) => {
        await use(uniqueFactory(process.env.RUN_ID ?? newRunId(), workerInfo.workerIndex, 50, workerInfo.project.name));
      },
      { scope: 'worker' },
    ],
    knownFailures: [
      async ({ svc }, use) => {
        await use(loadRegistry(svc.dir));
      },
      { scope: 'worker' },
    ],
    workMeter: [
      async ({ svc }, use, workerInfo) => {
        // Per-test deltas mean something only when nothing else runs beside the test: one worker.
        const meter =
          process.env[WORK_FEED_ENV] === '1' && workerInfo.config.workers === 1
            ? await WorkMeter.open(svc.env).catch(() => undefined)
            : undefined;
        await use(meter);
        await meter?.close();
      },
      { scope: 'worker' },
    ],
    workFeed: [
      async ({ workMeter }, use, testInfo) => {
        if (!workMeter?.readable) {
          await use();
          return;
        }
        const before = await workMeter.snapshot();
        await use();
        const after = await workMeter.snapshot();
        // The name the observed-call feed gives the test, so the two feeds join.
        appendWorkLine(workFeedFile(reportsDir, process.env.RUN_ID ?? 'run', testInfo.workerIndex), {
          test: testInfo.titlePath.slice(1).join(' > '),
          ...workMeter.counts(before, after),
        });
      },
      { auto: true },
    ],
    knownFailure: [
      async ({ knownFailures }, use, testInfo) => {
        // The title as the JUnit report and the registry check see it: describe blocks and test, without the file.
        const { active } = lookup(knownFailures, testInfo.titlePath.slice(1).join(' › '), today());
        if (active) {
          testInfo.annotations.push(annotationFor(active));
          testInfo.fail(true, `known failure ${active.ticket}: ${active.reason}`);
        }
        await use();
      },
      { auto: true },
    ],
    // Playwright's own request context, behind the write guard: a test that skips the client is held to the same rule.
    request: async ({ request, svc }, use) => {
      await use(guardRequest(request, svc.env, svc.schemathesis));
    },
    traceId: async ({ svc }, use, testInfo) => {
      const traceId = newTraceId();
      const startedAt = new Date().toISOString();
      await use(traceId);
      // The log check attributes the lines of the run to the tests by this (docs/logs.md); only while a capture runs.
      const dir = activeLogsDir(svc.name);
      if (dir)
        recordTestWindow(dir, testInfo.workerIndex, {
          test: testInfo.titlePath.slice(1).join(' › '),
          project: testInfo.project.name,
          traceId,
          startedAt,
          endedAt: new Date().toISOString(),
        });
    },
    logs: async ({ svc, traceId }, use) => {
      await use(
        new Logs({
          reportsDir,
          service: svc.name,
          config: svc.logs ?? DEFAULT_LOGS,
          traceId,
          extraKnown: () => seededUserSecrets(svc),
        }),
      );
    },
    api: async ({ request, svc, contract, auth, traceId }, use, testInfo) => {
      const observed = resolve(reportsDir, 'observed', `${process.env.RUN_ID ?? 'run'}-w${testInfo.workerIndex}.jsonl`);
      const recorder = new CallRecorder(observed, testInfo.titlePath.slice(1).join(' > '));
      // The client guards each call by its operation itself (allowWrites and readOnlyPaths name templates).
      await use(new ApiClient<P, D>(unguarded(request), svc, contract, auth, recorder, traceId));
      if (testInfo.status !== testInfo.expectedStatus && recorder.calls.length > 0) {
        await testInfo.attach('http-calls.json', {
          body: JSON.stringify(recorder.calls, null, 2),
          contentType: 'application/json',
        });
      }
    },
  });
}

export { expect };
