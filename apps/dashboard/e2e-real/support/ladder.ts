/**
 * Evidence for the stage ladder story (docs/stages.md): the builds of release 1.0.0 and the decision documents the
 * real `vgate push --build-digest` binds to them. A decision here is what `vgate decide` writes for ONE service
 * (decisionEvidence), with the verdict word and a note chosen by the step: the note keeps two pushes from being the
 * same evidence (a bundle's id is derived from the document's hash, so identical documents are one run).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decisionEvidence } from './evidence.ts';

export const RELEASE = '1.0.0';
/** A full-length commit: the release names it; the decisions below judge a commit of their own. */
export const RELEASE_COMMIT = '5ca1ab1e5ca1ab1e5ca1ab1e5ca1ab1e5ca1ab1e';
const DECIDED_COMMIT = 'd0c0d0c0d0c0d0c0d0c0d0c0d0c0d0c0d0c0d0c0';

export const ORDERS = 'orders';
export const PAYMENTS = 'payments';
export const ORDERS_DIGEST = `sha256:${'a1'.repeat(32)}`;
export const PAYMENTS_DIGEST = `sha256:${'b2'.repeat(32)}`;
/** Another build of orders: the run that tested it says nothing about the release. */
export const ORDERS_OTHER_DIGEST = `sha256:${'c3'.repeat(32)}`;

/** `blocked` is a failed decision, `merge` a passed one (packages/schema/bundle.ts outcomeOf). */
export type Verdict = 'merge' | 'blocked';

/** Writes one service's decision document (and vgate.yaml) under `dir`, for `vgate push --root <dir>`. */
export function releaseDecision(dir: string, service: string, verdict: Verdict, note: string): void {
  decisionEvidence(dir, DECIDED_COMMIT, { service, decision: 'merge' });
  const file = join(dir, 'reports', 'decision.json');
  const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  doc.decision = verdict;
  doc.reasons = [note];
  writeFileSync(file, JSON.stringify(doc, null, 2));
}
