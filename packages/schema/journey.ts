/**
 * Cross-service journeys (docs/journeys.md): the `journey` block of a journey run's `verdict.json`, and how a bundle
 * manifest's `journey` block must agree with it. Shared by the CLI (the journey gate writes the block, `vgate push`
 * copies it into the manifest), the server (which checks the two agree and stores the members) and the dashboard.
 * Part of the CLI runtime: no dependencies.
 */
import type { ManifestJourney } from './bundle.ts';

/** A journey's or a member's name: the services' grammar (they share `<servicesDir>`). */
export const JOURNEY_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The digest a release binds. */
export const RELEASE_DIGEST = /^sha256:[0-9a-f]{64}$/;

export const CONTRACT_STATES = ['compatible', 'breaking', 'unknown'] as const;
export type ContractState = (typeof CONTRACT_STATES)[number];

export interface JourneyMemberResult {
  name: string;
  /** The project's service, or null for a member from outside the project. */
  service: string | null;
  /** The image run in a sealed environment (`vgate/orders-app:<hash>`, or the pinned ref); null on a shared one. */
  image: string | null;
  /** The build digest: the pinned or deployed one; null for a local build of a sealed run. */
  digest: string | null;
}

export interface JourneyEdgeResult {
  /** The consumer member. */
  from: string;
  /** The consumer's dependency the edge replaces (its stub in the service's own gate). */
  dependency: string;
  /** The provider member. */
  to: string;
  /** The consumer's copy of the provider's contract against the provider's own (cli/guard.ts contractRule). */
  contract: ContractState;
  /** Bytes the edge carried during the run (the edge's proxy counters); null on a shared environment. */
  bytes: number | null;
}

export interface JourneyVerdictBlock {
  name: string;
  /** `local` (sealed) or the stage environment it ran against. */
  env: string;
  sealed: boolean;
  members: JourneyMemberResult[];
  edges: JourneyEdgeResult[];
  /** Tests tagged `@sealed` that a shared environment did not run: never counted as passed. */
  notRun: string[];
}

export const JOURNEY_LIMITS = { members: 30, edges: 200, notRun: 2000, text: 500 } as const;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/;
const ENV = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** The problems with a verdict's `journey` block, in plain words; empty when valid. Never throws. */
export function validateJourneyBlock(value: unknown): string[] {
  const out: string[] = [];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return ['journey must be an object'];
  const j = value as Record<string, unknown>;
  if (typeof j.name !== 'string' || !JOURNEY_NAME.test(j.name)) out.push('journey.name must be a journey name');
  if (typeof j.env !== 'string' || !ENV.test(j.env)) out.push('journey.env must be an environment name');
  if (typeof j.sealed !== 'boolean') out.push('journey.sealed must be a boolean');
  if (j.sealed === true && j.env !== 'local') out.push('a sealed journey run has env local');

  const names = new Set<string>();
  if (!Array.isArray(j.members) || j.members.length < 2 || j.members.length > JOURNEY_LIMITS.members)
    out.push(`journey.members must list 2 to ${JOURNEY_LIMITS.members} members`);
  else
    j.members.forEach((raw, i) => {
      const at = `journey.members[${i}]`;
      const m = raw as Record<string, unknown> | null;
      if (typeof m !== 'object' || m === null) return void out.push(`${at} must be an object`);
      if (typeof m.name !== 'string' || !JOURNEY_NAME.test(m.name)) out.push(`${at}.name must be a member name`);
      else if (names.has(m.name)) out.push(`${at}.name ${m.name} appears twice`);
      else names.add(m.name);
      if (m.service !== null && (typeof m.service !== 'string' || !JOURNEY_NAME.test(m.service)))
        out.push(`${at}.service must be a service name or null`);
      if (m.image !== null && (typeof m.image !== 'string' || m.image.length > 500 || CONTROL.test(m.image)))
        out.push(`${at}.image must be an image reference or null`);
      if (m.digest !== null && (typeof m.digest !== 'string' || !RELEASE_DIGEST.test(m.digest)))
        out.push(`${at}.digest must be sha256:<64 hex> or null`);
    });

  if (!Array.isArray(j.edges) || j.edges.length > JOURNEY_LIMITS.edges)
    out.push(`journey.edges must be an array of at most ${JOURNEY_LIMITS.edges}`);
  else
    j.edges.forEach((raw, i) => {
      const at = `journey.edges[${i}]`;
      const e = raw as Record<string, unknown> | null;
      if (typeof e !== 'object' || e === null) return void out.push(`${at} must be an object`);
      for (const key of ['from', 'to'] as const)
        if (typeof e[key] !== 'string' || !names.has(e[key])) out.push(`${at}.${key} must name a member`);
      if (typeof e.dependency !== 'string' || !JOURNEY_NAME.test(e.dependency))
        out.push(`${at}.dependency must be a dependency name`);
      if (!CONTRACT_STATES.includes(e.contract as ContractState)) out.push(`${at}.contract is not valid`);
      if (e.bytes !== null && (typeof e.bytes !== 'number' || !Number.isInteger(e.bytes) || e.bytes < 0))
        out.push(`${at}.bytes must be a whole number or null`);
      if (j.sealed === false && e.bytes !== null) out.push(`${at}.bytes is null on a shared environment`);
    });

  if (
    !Array.isArray(j.notRun) ||
    j.notRun.length > JOURNEY_LIMITS.notRun ||
    j.notRun.some((t) => typeof t !== 'string' || t.length > JOURNEY_LIMITS.text || CONTROL.test(t))
  )
    out.push(`journey.notRun must list at most ${JOURNEY_LIMITS.notRun} test titles`);
  else if (j.sealed === true && j.notRun.length > 0) out.push('a sealed journey run runs every test');
  return out;
}

/** The manifest block `vgate push` sends for a verdict's journey block. */
export function manifestJourney(block: JourneyVerdictBlock): ManifestJourney {
  return {
    name: block.name,
    env: block.env,
    members: block.members.map((m) => ({ name: m.name, service: m.service, digest: m.digest })),
  };
}

/** Why a manifest's journey block does not match the signed verdict's; null when it does. */
export function journeyMismatch(manifest: ManifestJourney, verdict: JourneyVerdictBlock): string | null {
  if (manifest.name !== verdict.name) return 'journey.name does not match the verdict';
  if (manifest.env !== verdict.env) return 'journey.env does not match the verdict';
  const key = (m: { name: string; service: string | null; digest: string | null }) =>
    `${m.name}\u0000${m.service ?? ''}\u0000${m.digest ?? ''}`;
  const a = manifest.members.map(key).sort();
  const b = verdict.members.map(key).sort();
  if (a.length !== b.length || a.some((k, i) => k !== b[i])) return 'journey.members do not match the verdict';
  return null;
}

/** Whether a journey run on a shared environment is partial: a member without a digest never counts for a release. */
export function isPartial(block: JourneyVerdictBlock): boolean {
  return !block.sealed && block.members.some((m) => m.digest === null);
}
