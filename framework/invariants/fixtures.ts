/**
 * The `invariants` Playwright fixture: a test that wants to check the service's invariants right after a batch job, in
 * the middle of a run, calls `await invariants.expectHold()` (every invariant of services/<svc>/invariants.yaml) or
 * `expectHold(['LEDGER-BALANCED'])`. A service builds its `test` from `createInvariantsTest<paths>()` (or merges it
 * with another with Playwright's mergeTests).
 *
 * The queries see the whole database as it is committed at that moment, including the data of other tests running in
 * parallel workers, and a half-finished flow of theirs. That is the point: an invariant must hold at every committed
 * state, not only when one test has finished. A rule that is only true "when nothing else runs" is not an invariant:
 * write it as a test instead.
 *
 * It never passes on nothing: a service without invariants.yaml, an empty id list, an unknown id, an error, a timeout
 * and an unreachable database all fail the test.
 */
import { createDepsTest } from '../deps/fixtures.ts';
import type { DataPath } from '../http/client.ts';
import { loadInvariants } from './config.ts';
import { assertHold, evaluateInvariants } from './runner.ts';

export interface InvariantsFixture {
  /** Fails the test unless every named invariant (all of them by default) holds right now. */
  expectHold(ids?: string[]): Promise<void>;
}

export interface InvariantsWorkerFixtures {
  invariants: InvariantsFixture;
}

/** `D` is createTest's: where the envelope's success data sits, for the type of `expectSuccess`. */
export function createInvariantsTest<P, D extends DataPath = undefined>() {
  return createDepsTest<P, D>().extend<object, InvariantsWorkerFixtures>({
    invariants: [
      async ({ svc }, use) => {
        await use({
          async expectHold(ids) {
            const declared = loadInvariants(svc.dir);
            if (declared === undefined) throw new Error(`${svc.name} has no invariants.yaml: nothing to check`);
            if (ids !== undefined && ids.length === 0)
              throw new Error('expectHold([]) names no invariant: pass ids, or none for every invariant');
            const unknown = (ids ?? []).filter((id) => !declared.some((inv) => inv.id === id));
            if (unknown.length > 0)
              throw new Error(
                `unknown invariant ${unknown.join(', ')} (invariants.yaml has: ${declared.map((inv) => inv.id).join(', ')})`,
              );
            const chosen = ids === undefined ? declared : declared.filter((inv) => ids.includes(inv.id));
            assertHold(await evaluateInvariants(chosen, svc));
          },
        });
      },
      { scope: 'worker' },
    ],
  });
}
