/**
 * An in-memory vgate server for the e2e tests: every /api/v1 call is answered by Playwright route interception,
 * following apps/server/openapi.yaml (status codes, Error bodies, CSRF on writes, cursor pages). This is the one
 * switchable layer: with VGATE_E2E_SERVER set, tests run against a real server and nothing here is installed.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Page, Route } from '@playwright/test';
import { servedAs, validateManifest } from '../../../../packages/schema/bundle.ts';
import type {
  AgentPolicy,
  CiIdentity,
  CiIdentityInput,
  Job,
  JobBudget,
  JobKind,
  Approval,
  AuditEntry,
  BundleManifest,
  ChangeDetail,
  ChangeSummary,
  GithubIntegration,
  Incident,
  IncidentInput,
  Kpis,
  EnrollmentToken,
  Me,
  Member,
  NotificationRule,
  Project,
  ProjectCriteria,
  ReleaseJourneys,
  JourneyRun,
  RunDetail,
  RunSummary,
  ReadToken,
  ReleaseSignOff,
  Runner,
  Stage,
  StageLadder,
  User,
  TrustReceipt,
} from '../../src/api/types.ts';
import {
  AGENT_POLICY,
  CI_IDENTITIES,
  CI_ISSUERS,
  STAGE_LADDER,
  agentRuns,
  ciRuns,
  mobileRuns,
  readTokensFixture,
  releasesFixture,
  type ReleaseRecord,
  jobsFixture,
  auditEntries as AUDIT,
  INCIDENTS,
  kpisFixture,
  BLOBS,
  MEMBERS,
  NOTIFICATIONS,
  PASSWORD,
  PROJECT,
  RUNNERS,
  USERS,
  buildRuns,
  statsFor,
} from './fixtures.ts';
import {
  projectCriteria,
  releaseCriteriaAnswer,
  releaseCriteriaFixture,
  type ReleaseCriteriaData,
} from './criteria.ts';
import {
  journeyRunsFixture,
  projectJourneys,
  releaseJourneyFixture,
  releaseJourneysAnswer,
  type ReleaseJourneyData,
} from './journeys.ts';
import { checkPromotion, releaseOf } from './releases.ts';

export const CSRF = 'csrf-test-token';
/** The mocked chain's newest entry (what GET /audit/head answers). */
export const AUDIT_HEAD = { seq: 1284, hash: '9f2c4e6a8b0d1f3e5a7c9b1d3f5e7a9c0b2d4f6e8a0c2e4b6d8f0a2c4e6b8d0f' };

interface Pending {
  manifest: BundleManifest;
  uploader: User;
  missing: Set<string>;
  runId: string | null;
}

type HeadGroup = NonNullable<ChangeDetail['head']>['groups'][number];

/**
 * The server's one decision rule (apps/server/src/decisions.ts, docs/platform.md), for a change's runs.
 *
 * - The head is the newest commit the change's runner runs reported (pull-request head commits when it has any, else
 *   the commits they checked out), the one that first appeared last: a late run for an older commit never moves it.
 * - Every (service, stage) that decided on any commit of the change is expected on the head.
 * - A group on the head stands for its latest decision and that run's latest sign-off: failed or rejected is blocked;
 *   passed, or approved after it needed a person (attention, or neutral: nothing judged), is clear; else waiting.
 * - A rejection holds the group blocked until a newer decision of the group is approved without having failed, or
 *   the rejected run itself is approved again (a pass on its own never lifts it).
 * - An expected group with no decision on the head is missing, unless a qa_lead or admin acknowledged it on the
 *   head's latest decision (an approval with acknowledgesMissing).
 * - Blocked anywhere rejects; else waiting or missing keeps it open; else accepted, when its last group cleared.
 */
export function decisionState(runs: RunDetail[]): {
  state: ChangeSummary['state'];
  acceptedAt: string | null;
  head: ChangeDetail['head'];
} {
  const runner = runs
    .filter((r) => r.origin.type === 'runner')
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  const decisions = runs.filter((r) => r.kind === 'decision').sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  if (decisions.length === 0) return { state: 'open', acceptedAt: null, head: null };
  const usesHeads = runner.some((r) => r.pullRequest?.headSha);
  const code = (r: RunDetail) => (usesHeads ? r.pullRequest?.headSha : r.commit.sha) ?? r.commit.sha ?? '';
  const firstSeen = new Map<string, string>();
  for (const r of runner) if (code(r) && !firstSeen.has(code(r))) firstSeen.set(code(r), r.receivedAt);
  const headSha =
    [...firstSeen.entries()].sort((a, b) => a[1].localeCompare(b[1])).at(-1)?.[0] ??
    code(decisions.at(-1) as RunDetail);
  const key = (r: { service?: string | null; stage: string }) => `${r.service ?? ''}|${r.stage}`;
  const expected = new Map<string, { service: string | null; stage: string }>();
  for (const r of decisions) expected.set(key(r), { service: r.service ?? null, stage: r.stage });
  const onHead = decisions.filter((r) => code(r) === headSha);
  const latestOnHead = onHead.at(-1);
  const acknowledged = !!latestOnHead?.approvals.some((a) => a.acknowledgesMissing);
  const lastSignOff = (r: RunDetail | undefined) => r?.approvals.at(-1)?.at ?? '';
  const groups: HeadGroup[] = [];
  let clearedAt = '';
  for (const [k, g] of expected) {
    const group = onHead.filter((r) => key(r) === k);
    const latest = group.at(-1);
    const where = `${g.service ?? 'project'} · ${g.stage}`;
    if (!latest) {
      // Acknowledged missing groups drop off the head; the approval carries the trail.
      if (!acknowledged)
        groups.push({
          ...g,
          kind: 'decision',
          state: 'missing',
          runId: null,
          reason: `Waiting for ${where} on this commit`,
        });
      continue;
    }
    const rejectedAt = group
      .map((r, i) => (r.approval === 'rejected' ? i : -1))
      .filter((i) => i >= 0)
      .at(-1);
    const held =
      rejectedAt !== undefined &&
      !group.slice(rejectedAt + 1).some((r) => r.approval === 'approved' && r.outcome !== 'failed');
    let state: HeadGroup['state'];
    let reason: string;
    if (latest.outcome === 'failed') [state, reason] = ['blocked', `The latest decision for ${where} failed`];
    else if (held) [state, reason] = ['blocked', `Rejected in vgate; sign off the new run of ${where}`];
    else if (latest.outcome === 'passed' || latest.approval === 'approved') {
      state = 'clear';
      reason = `${where} passed or was approved`;
      const cleared = latest.outcome === 'passed' ? latest.receivedAt : lastSignOff(latest);
      if (cleared > clearedAt) clearedAt = cleared;
    } else [state, reason] = ['waiting', `${where} needs a person`];
    groups.push({ ...g, kind: 'decision', state, runId: latest.id, reason });
  }
  // Agent verification runs on the head are groups of their own (docs/agents.md): a failed one blocks, attention
  // waits for a sign-off, passed is clear. They are never expected on a new head.
  const verifications = runs.filter((r) => r.kind === 'verification' && code(r) === headSha);
  const vgroups = new Map<string, RunDetail[]>();
  for (const r of verifications.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt)))
    vgroups.set(key(r), [...(vgroups.get(key(r)) ?? []), r]);
  for (const group of vgroups.values()) {
    const latest = group.at(-1) as RunDetail;
    const where = `${latest.service ?? 'project'} · ${latest.stage}`;
    const g = { kind: 'verification' as const, service: latest.service ?? null, stage: latest.stage, runId: latest.id };
    if (latest.outcome === 'failed' || latest.approval === 'rejected')
      groups.push({ ...g, state: 'blocked', reason: `The agent verification of ${where} proved a regression` });
    else if (latest.outcome === 'passed' || latest.approval === 'approved')
      groups.push({ ...g, state: 'clear', reason: `The agent verification of ${where} is clear` });
    else groups.push({ ...g, state: 'waiting', reason: `The agent verification of ${where} has notes for a person` });
  }
  const blocked = groups.some((x) => x.state === 'blocked');
  const waiting = groups.some((x) => x.state === 'waiting');
  const missing = groups.some((x) => x.state === 'missing');
  const head = { sha: headSha, groups, acknowledgeable: missing && !blocked && !waiting };
  if (blocked) return { state: 'rejected', acceptedAt: null, head };
  if (waiting || missing || onHead.length === 0) return { state: 'open', acceptedAt: null, head };
  if (acknowledged && lastSignOff(latestOnHead) > clearedAt) clearedAt = lastSignOff(latestOnHead);
  return { state: 'accepted', acceptedAt: clearedAt || (latestOnHead as RunDetail).receivedAt, head };
}

export class MockApi {
  users: User[] = structuredClone(USERS);
  passwords = new Map<string, string>(USERS.filter((u) => u.hasPassword).map((u) => [u.email, PASSWORD]));
  projects: Project[] = [structuredClone(PROJECT)];
  members: Member[] = structuredClone(MEMBERS);
  runners: Runner[] = structuredClone(RUNNERS);
  runs: RunDetail[] = buildRuns();
  rules: NotificationRule[] = structuredClone(NOTIFICATIONS);
  audit: AuditEntry[] = AUDIT();
  pending = new Map<string, Pending>();
  tokens: EnrollmentToken[] = [
    {
      id: 'cc000000-0000-4000-8000-000000000001',
      issuedBy: { id: USERS[0]?.id ?? '', name: 'Rina Wijaya' },
      createdAt: '2026-09-28T08:00:00Z',
      expiresAt: '2026-09-28T09:00:00Z',
      usedAt: '2026-09-28T08:12:00Z',
      revokedAt: null,
      state: 'used',
    },
  ];
  current: User | null = null;
  /** No user exists yet: the first-run setup page is the way in. */
  fresh = false;
  oidc = { enabled: true, label: 'Google Workspace' };
  /** Every request seen, for assertions (`method path`). */
  calls: string[] = [];
  /** Requests that changed state without the CSRF header (should stay empty). */
  csrfMisses: string[] = [];
  latencyMs = 0;
  /** Forces small /changes pages (the feed's paging and de-duplication). */
  changePageSize: number | null = null;
  incidents: Incident[] = structuredClone(INCIDENTS);
  /** A fixed answer for GET /kpis; null derives the fixture for the window. */
  kpis: Kpis | null = null;
  github: GithubIntegration = {
    configured: false,
    repo: null,
    statusContext: 'vgate/sign-off',
    lastDeliveredAt: null,
    lastError: null,
  };
  githubToken: string | null = null;
  /** The server was started without VGATE_SECRET_KEY: configuring GitHub answers 503. */
  secretKeyMissing = false;
  /** Statuses the next blob uploads answer with before succeeding. */
  blobFailures: number[] = [];
  /** Agent jobs, newest first, and the project's agent policy (docs/agents.md). */
  jobs: Job[] = structuredClone(jobsFixture());
  agentPolicy: AgentPolicy | null = structuredClone(AGENT_POLICY);
  /** Runs agent jobs produced: GET /runs/{id} finds them; the runs list does not count them. */
  agentRuns: RunDetail[] = agentRuns();

  /** The project's stage ladder, its releases, CI identities and read tokens (docs/stages.md). */
  stageLadder: StageLadder = structuredClone(STAGE_LADDER);
  releases: ReleaseRecord[] = structuredClone(releasesFixture());
  ciIdentities: CiIdentity[] = structuredClone(CI_IDENTITIES);
  readTokens: ReadToken[] = readTokensFixture();
  /** Runs pushed with a CI credential: reachable by id, kept out of the runs list's counts. */
  ciRuns: RunDetail[] = ciRuns();
  /** Runs of a mobile service (docs/mobile.md): reachable by id, kept out of the runs list's counts. */
  mobileRuns: RunDetail[] = mobileRuns();
  /** The secret the last read token was created with (a test checks the page showed exactly it, once). */
  lastReadToken: string | null = null;
  /** Forces small /releases pages (the list's paging and de-duplication). */
  releasePageSize: number | null = null;
  /** Each release's acceptance criteria per stage and service (support/criteria.ts). */
  releaseCriteria: ReleaseCriteriaData = releaseCriteriaFixture(this.releases);
  /** A server that says every stage's criteria are met whatever the evidence holds: the page must not believe it. */
  criteriaAlwaysMet = false;
  /** A fixed answer for GET /criteria (a test builds one that contradicts itself); null derives it from the branch. */
  projectCriteriaOverride: ProjectCriteria | null = null;
  /** The newest journey run of each journey, per branch (support/journeys.ts); a test edits it to build a case. */
  journeyRuns: Record<string, JourneyRun[]> = journeyRunsFixture();
  /** The journey runs the server holds for each release's stage (support/journeys.ts). */
  releaseJourneys: ReleaseJourneyData = releaseJourneyFixture(this.releases);
  /** A server that says every stage's journeys are met whatever the evidence holds: the page must not believe it. */
  journeysAlwaysMet = false;
  /** A fixed answer for a release's journeys (a test builds one that contradicts itself); null derives it. */
  releaseJourneysOverride: ReleaseJourneys | null = null;

  static fresh(): MockApi {
    const api = new MockApi();
    api.fresh = true;
    api.users = [];
    api.projects = [];
    api.members = [];
    api.runners = [];
    api.runs = [];
    api.rules = [];
    api.audit = [];
    api.jobs = [];
    return api;
  }

  /** Every account's saved locale (what a test's `prefer` pins for the mocked server). */
  setLocales(locale: 'id' | 'en'): this {
    for (const user of this.users) user.locale = locale;
    return this;
  }

  signInAs(email: string): this {
    this.current = this.users.find((u) => u.email === email) ?? null;
    return this;
  }

  memberRole(user: User | null, slug: string) {
    if (!user) return null;
    return slug === PROJECT.slug ? (this.members.find((m) => m.user.id === user.id)?.role ?? null) : null;
  }

  me(): Me {
    const user = this.current as User;
    return {
      user,
      memberships: this.members
        .filter((m) => m.user.id === user.id)
        .map((m) => ({ project: PROJECT.slug, role: m.role })),
      csrfToken: CSRF,
    };
  }

  summary(run: RunDetail): RunSummary {
    const {
      files: _f,
      documents: _d,
      approvals: _a,
      signature: _s,
      consistency: _c,
      vgateVersion: _v,
      finishedAt: _fi,
      build: _b,
      ...rest
    } = run;
    return rest;
  }

  async install(page: Page): Promise<void> {
    await page.route('**/api/v1/**', (route) => this.handle(route));
  }

  private async handle(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const method = request.method();
    this.calls.push(`${method} ${path}`);
    if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));

    const json = (status: number, body?: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });
    const error = (status: number, code: string, message: string) => json(status, { error: code, message });
    const body = (): Record<string, unknown> => {
      try {
        return (request.postDataJSON() as Record<string, unknown>) ?? {};
      } catch {
        return {};
      }
    };

    // Sessions need the CSRF token on every write (except the unauthenticated auth endpoints).
    const open = ['/auth/login', '/auth/setup'].includes(path);
    if (method !== 'GET' && !open && this.current && request.headers()['x-vgate-csrf'] !== CSRF) {
      this.csrfMisses.push(`${method} ${path}`);
      return error(403, 'forbidden', 'Missing or wrong CSRF token.');
    }

    // ---------------------------------------------------------------- auth
    if (path === '/auth/oidc' && method === 'GET') return json(200, this.oidc);
    if (path === '/auth/setup' && method === 'GET') return json(200, { needed: this.users.length === 0 });
    if (path === '/auth/setup' && method === 'POST') {
      if (!this.fresh || this.users.length) return error(409, 'conflict', 'This server already has an administrator.');
      const b = body();
      if (typeof b.password !== 'string' || b.password.length < 12)
        return error(400, 'bad_request', 'The password must have at least 12 characters.');
      const user: User = {
        id: randomUUID(),
        email: String(b.email),
        name: String(b.name),
        role: 'admin',
        disabled: false,
        hasPassword: true,
        mustChangePassword: false,
        createdAt: new Date().toISOString(),
      };
      this.users.push(user);
      this.passwords.set(user.email, b.password);
      this.fresh = false;
      this.current = user;
      return json(201, this.me());
    }
    if (path === '/auth/login' && method === 'POST') {
      const b = body();
      const user = this.users.find((u) => u.email === b.email);
      if (!user || this.passwords.get(user.email) !== b.password || user.disabled)
        return error(401, 'unauthorized', 'Wrong email or password.');
      this.current = user;
      return json(200, this.me());
    }
    if (!this.current) return error(401, 'unauthorized', 'Sign in first.');
    const me = this.current;
    const admin = me.role === 'admin';

    // A password an admin set must be replaced before anything else (as the server does).
    const temporary = me.mustChangePassword;
    if (temporary && !['GET /auth/me', 'POST /auth/password', 'POST /auth/logout'].includes(`${method} ${path}`))
      return error(403, 'forbidden', 'Choose your own password first (POST /auth/password).');
    if (path === '/auth/me' && method === 'GET') return json(200, this.me());
    if (path === '/auth/logout' && method === 'POST') {
      this.current = null;
      return json(204);
    }
    if (path === '/auth/profile' && method === 'PATCH') {
      const b = body();
      if (typeof b.name === 'string') me.name = b.name;
      if (b.locale === 'id' || b.locale === 'en') me.locale = b.locale;
      return json(200, this.me());
    }
    if (path === '/auth/password' && method === 'POST') {
      const b = body();
      if (this.passwords.get(me.email) !== b.currentPassword) return error(401, 'unauthorized', 'Wrong password.');
      this.passwords.set(me.email, String(b.newPassword));
      me.mustChangePassword = false;
      return json(204);
    }

    // ---------------------------------------------------------------- users
    if (path === '/users' && method === 'GET') {
      const email = url.searchParams.get('email');
      if (email !== null) return json(200, { items: this.users.filter((u) => u.email === email) });
      if (!admin) return error(403, 'forbidden', 'Instance admins only.');
      return json(200, { items: this.users });
    }
    if (path === '/users' && method === 'POST') {
      if (!admin) return error(403, 'forbidden', 'Instance admins only.');
      const b = body();
      if (this.users.some((u) => u.email === b.email)) return error(409, 'conflict', 'A user with that email exists.');
      const user: User = {
        id: randomUUID(),
        email: String(b.email),
        name: String(b.name),
        role: (b.role as User['role']) ?? 'member',
        disabled: false,
        hasPassword: typeof b.password === 'string',
        locale: b.locale as User['locale'],
        createdAt: new Date().toISOString(),
        mustChangePassword: typeof b.password === 'string',
      };
      this.users.push(user);
      if (typeof b.password === 'string') this.passwords.set(user.email, b.password);
      return json(201, user);
    }
    const pw = /^\/users\/([^/]+)\/password$/.exec(path);
    if (pw && method === 'POST') {
      if (!admin) return error(403, 'forbidden', 'Instance admins only.');
      const user = this.users.find((u) => u.id === pw[1]);
      if (!user) return error(404, 'not_found', 'No such user.');
      if (user.id === me.id) return error(400, 'bad_request', 'Change your own password with POST /auth/password.');
      const raw = body().password;
      const password = typeof raw === 'string' ? raw : '';
      if (password.length < 12) return error(400, 'bad_request', 'At least 12 characters.');
      this.passwords.set(user.email, password);
      user.mustChangePassword = true;
      return json(200, user);
    }
    let m = /^\/users\/([^/]+)$/.exec(path);
    if (m && method === 'PATCH') {
      if (!admin) return error(403, 'forbidden', 'Instance admins only.');
      const user = this.users.find((u) => u.id === m?.[1]);
      if (!user) return error(404, 'not_found', 'No such user.');
      Object.assign(user, body());
      return json(200, user);
    }

    // ---------------------------------------------------------------- projects
    if (path === '/projects' && method === 'GET')
      return json(200, {
        items: this.projects
          .filter((p) => admin || this.memberRole(me, p.slug))
          .map((p) => ({ ...p, myRole: this.memberRole(me, p.slug) })),
      });
    if (path === '/projects' && method === 'POST') {
      if (!admin) return error(403, 'forbidden', 'Instance admins only.');
      const b = body();
      if (this.projects.some((p) => p.slug === b.slug)) return error(409, 'conflict', 'That short name is taken.');
      const project: Project = {
        slug: String(b.slug),
        name: String(b.name),
        repoUrl: (b.repoUrl as string) ?? null,
        createdAt: new Date().toISOString(),
        myRole: 'admin',
      };
      this.projects.push(project);
      return json(201, project);
    }
    m = /^\/projects\/([^/]+)(\/.*)?$/.exec(path);
    if (m) {
      const slug = m[1] ?? '';
      const rest = m[2] ?? '';
      const project = this.projects.find((p) => p.slug === slug);
      const role = this.memberRole(me, slug);
      if (!project || (!role && !admin)) return error(404, 'not_found', 'No such project.');
      const manage = role === 'admin' || (admin && !role);
      if (rest === '' && method === 'GET') return json(200, { ...project, myRole: role });
      if (rest === '/members' && method === 'GET') return json(200, { items: this.members });
      const mm = /^\/members\/([^/]+)$/.exec(rest);
      if (mm) {
        if (!manage) return error(403, 'forbidden', 'Project admins only.');
        const userId = mm[1];
        if (method === 'PUT') {
          const user = this.users.find((u) => u.id === userId);
          if (!user) return error(404, 'not_found', 'No such user.');
          const newRole = body().role as Member['role'];
          const existing = this.members.find((x) => x.user.id === userId);
          if (
            existing?.role === 'admin' &&
            newRole !== 'admin' &&
            this.members.filter((x) => x.role === 'admin').length === 1
          )
            return error(409, 'conflict', 'The last admin cannot be demoted.');
          if (existing) existing.role = newRole;
          else this.members.push({ user, role: newRole, addedAt: new Date().toISOString() });
          return json(
            200,
            this.members.find((x) => x.user.id === userId),
          );
        }
        if (method === 'DELETE') {
          this.members = this.members.filter((x) => x.user.id !== userId);
          return json(204);
        }
      }
      if (rest === '/enrollment-tokens' && method === 'GET') {
        if (!(manage || role === 'qa_lead')) return error(403, 'forbidden', 'Admins and QA leads only.');
        return json(200, { items: [...this.tokens].reverse() });
      }
      const tm = /^\/enrollment-tokens\/([^/]+)$/.exec(rest);
      if (tm && method === 'DELETE') {
        if (!(manage || role === 'qa_lead')) return error(403, 'forbidden', 'Admins and QA leads only.');
        const token = this.tokens.find((x) => x.id === tm[1]);
        if (!token || token.state !== 'active') return error(404, 'not_found', 'No such unused token.');
        token.state = 'revoked';
        token.revokedAt = new Date().toISOString();
        return json(204);
      }
      if (rest === '/enrollment-tokens' && method === 'POST') {
        if (!(manage || role === 'qa_lead')) return error(403, 'forbidden', 'Admins and QA leads only.');
        const minutes = Number(body().expiresInMinutes ?? 60);
        this.tokens.push({
          id: randomUUID(),
          issuedBy: { id: me.id, name: me.name },
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + minutes * 60_000).toISOString(),
          usedAt: null,
          revokedAt: null,
          state: 'active',
        });
        return json(201, {
          token: 'vgr_enr_3kQ9xT2mW7pL5nB8vC1zR4yH', // gitleaks:allow (invented test fixture)
          expiresAt: new Date(Date.now() + minutes * 60_000).toISOString(),
        });
      }
      if (rest === '/runners' && method === 'GET') return json(200, { items: this.runners });
      const rm = /^\/runners\/([^/]+)$/.exec(rest);
      if (rm && method === 'DELETE') {
        if (!(manage || role === 'qa_lead')) return error(403, 'forbidden', 'Admins and QA leads only.');
        const runner = this.runners.find((r) => r.id === rm[1]);
        if (!runner) return error(404, 'not_found', 'No such runner.');
        runner.revoked = true;
        runner.revokedAt = new Date().toISOString();
        return json(204);
      }
      if (rest === '/manual-bundles' && method === 'POST') {
        if (role === 'stakeholder' || !role) return error(403, 'forbidden', 'Stakeholders cannot upload results.');
        const manifest = body() as unknown as BundleManifest;
        // The server validates the manifest with the schema's own rules (criteria included): 422 with the problems.
        const problems = validateManifest(manifest);
        if (problems.length > 0)
          return json(422, { error: 'unprocessable', message: 'The manifest is not valid.', details: problems });
        if (manifest.kind !== 'manual' || manifest.project !== slug)
          return error(422, 'unprocessable', 'Not a manual bundle of this project.');
        const missing = new Set(manifest.artifacts.map((a) => a.sha256).filter((sha) => !BLOBS.has(sha)));
        this.pending.set(manifest.id, { manifest, uploader: me, missing, runId: null });
        return json(201, { bundleId: manifest.id, state: 'pending', missing: [...missing], runId: null });
      }
      if (rest === '/criteria' && method === 'GET') {
        const branch = url.searchParams.get('branch') ?? 'main';
        const only = url.searchParams.get('service') ?? undefined;
        if (branch.length < 1 || branch.length > 255)
          return error(400, 'bad_request', 'branch is 1 to 255 characters.');
        if (only !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(only))
          return error(400, 'bad_request', 'service is not a service name.');
        return json(200, this.projectCriteriaOverride ?? projectCriteria(branch, only));
      }
      if (rest === '/journeys' && method === 'GET') {
        if (!role) return error(403, 'forbidden', 'Your role may not do this.');
        const branch = url.searchParams.get('branch') ?? 'main';
        const only = url.searchParams.get('journey') ?? undefined;
        if (branch.length < 1 || branch.length > 255)
          return error(400, 'bad_request', 'branch is 1 to 255 characters.');
        if (only !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(only))
          return error(400, 'bad_request', 'journey is not a journey name.');
        return json(200, projectJourneys(this.journeyRuns, branch, only));
      }
      if (rest === '/runs' && method === 'GET') return json(200, this.listRuns(url.searchParams));
      if (rest === '/facets' && method === 'GET') {
        const uniq = (values: Array<string | null | undefined>) =>
          [...new Set(values.filter((v): v is string => !!v))].sort();
        return json(200, {
          services: uniq(this.runs.map((r) => r.service)),
          stages: uniq(this.runs.map((r) => r.stage)),
          branches: uniq(this.runs.map((r) => r.commit.branch)).slice(0, 50),
        });
      }
      if (rest === '/notifications' && method === 'GET') {
        if (!manage) return error(403, 'forbidden', 'Project admins only.');
        return json(200, { items: this.rules.map(({ secret: _s, ...r }) => r) });
      }
      if (rest === '/notifications' && method === 'POST') {
        if (!manage) return error(403, 'forbidden', 'Project admins only.');
        const b = body() as unknown as NotificationRule;
        const rule: NotificationRule = {
          ...b,
          id: randomUUID(),
          createdAt: new Date().toISOString(),
          hasSecret: b.channel === 'webhook',
        };
        this.rules.push(rule);
        return json(201, b.channel === 'webhook' ? { ...rule, secret: 'whsec_9fK2pQ7xL4mZ8nV3' } : rule); // gitleaks:allow (invented test fixture)
      }
      const nm = /^\/notifications\/([^/]+)$/.exec(rest);
      if (nm && method === 'DELETE') {
        this.rules = this.rules.filter((r) => r.id !== nm[1]);
        return json(204);
      }
      if (rest === '/audit' && method === 'GET') {
        if (!(manage || role === 'qa_lead')) return error(403, 'forbidden', 'Admins and QA leads only.');
        return json(200, { items: this.audit, nextCursor: null });
      }
      if (rest === '/changes' && method === 'GET') {
        const state = url.searchParams.get('state');
        let items = this.changes();
        if (state) items = items.filter((c) => c.state === state);
        const limit = this.changePageSize ?? Number(url.searchParams.get('limit') ?? 50);
        const offset = Number(url.searchParams.get('cursor') ?? 0);
        return json(200, {
          items: items.slice(offset, offset + limit),
          nextCursor: offset + limit < items.length ? String(offset + limit) : null,
        });
      }
      const rcpt = /^\/changes\/([^/]+)\/receipt$/.exec(rest);
      if (rcpt && method === 'GET') {
        const id = decodeURIComponent(rcpt[1] ?? '');
        const change = this.changes().find((c) => c.id === id);
        if (!change) return error(404, 'not_found', 'No such change.');
        // A small receipt: no signed runs and nothing anchored, so the summary shows the plain "not yet" sentences.
        const receipt: TrustReceipt = {
          schema: 'vgate.trust-receipt/1',
          generatedAt: new Date().toISOString(),
          project: { slug: 'toko-kopi', name: 'Toko Kopi' },
          change: { id, title: change.title, headSha: null },
          author: {
            kind: 'unknown',
            family: null,
            harness: null,
            model: null,
            sessionId: null,
            source: 'none',
            attested: false,
            runId: null,
          },
          runs: [],
          guard: { total: 0, approved: 0, approvers: [], findings: [] },
          approvals: [],
          overrides: [],
          releases: [],
          criteria: [],
          mutation: [],
          agentNotes: [],
          audit: { visible: true, entries: [], anchoredEntries: 0, anchor: null, firstAnchor: null },
          summary: {
            author: { kind: 'unknown', family: null, model: null, attested: false },
            runners: [],
            signatures: { verified: 0, total: 0 },
            guardFindings: { total: 0, approved: 0, approvers: [] },
            overrides: 0,
            anchoredAt: null,
          },
        } as unknown as TrustReceipt;
        return json(200, receipt);
      }
      const cm = /^\/changes\/([^/]+)$/.exec(rest);
      if (cm && method === 'GET') {
        const id = decodeURIComponent(cm[1] ?? '');
        const change = this.changes().find((c) => c.id === id);
        if (!change) return error(404, 'not_found', 'No such change.');
        const timeline = this.runs
          .filter((r) => r.change?.id === id)
          .map((r) => this.summary(r))
          .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
        const { head } = decisionState(this.runs.filter((r) => r.change?.id === id));
        return json(200, { ...change, timeline, head, incidents: this.incidents.filter((i) => i.changeId === id) });
      }
      if (rest === '/kpis' && method === 'GET')
        return json(200, this.kpis ?? kpisFixture(Number(url.searchParams.get('days') ?? 30)));
      if (rest === '/incidents' && method === 'GET') return json(200, { items: this.incidents, nextCursor: null });
      const writeIncidents = role === 'engineer' || role === 'qa_lead' || manage;
      if (rest === '/incidents' && method === 'POST') {
        if (!writeIncidents) return error(403, 'forbidden', 'Engineers, QA leads and admins record incidents.');
        const b = body() as unknown as IncidentInput;
        if (b.link && !/^https?:\/\//.test(b.link)) return error(400, 'bad_request', 'link must be http(s).');
        const incident: Incident = {
          ...b,
          id: randomUUID(),
          status: 'open',
          regressionTest: null,
          reportedBy: { id: me.id, name: me.name },
          createdAt: new Date().toISOString(),
          resolvedAt: null,
        };
        this.incidents.unshift(incident);
        return json(201, incident);
      }
      const im = /^\/incidents\/([^/]+)$/.exec(rest);
      if (im && method === 'PATCH') {
        if (!writeIncidents) return error(403, 'forbidden', 'Engineers, QA leads and admins update incidents.');
        const incident = this.incidents.find((i) => i.id === im[1]);
        if (!incident) return error(404, 'not_found', 'No such incident.');
        const b = body() as { status?: 'open' | 'resolved'; regressionTest?: string | null; changeId?: string | null };
        if (b.status) {
          incident.status = b.status;
          incident.resolvedAt = b.status === 'resolved' ? new Date().toISOString() : null;
        }
        if (b.regressionTest !== undefined) incident.regressionTest = b.regressionTest;
        if (b.changeId !== undefined) incident.changeId = b.changeId ?? undefined;
        return json(200, incident);
      }
      if (rest === '/integrations/github') {
        if (!(manage || role === 'qa_lead')) return error(403, 'forbidden', 'Admins and QA leads only.');
        if (method === 'GET') return json(200, this.github);
        if (!manage) return error(403, 'forbidden', 'Project admins only.');
        if (method === 'PUT') {
          if (this.secretKeyMissing)
            return error(503, 'unavailable', 'The server has no VGATE_SECRET_KEY: it cannot store the token.');
          const b = body() as { repo?: string; token?: string };
          if (!b.repo || !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(b.repo) || (b.token ?? '').length < 20)
            return error(400, 'bad_request', 'repo must be owner/name and token at least 20 characters.');
          this.githubToken = b.token ?? null;
          this.github = {
            configured: true,
            repo: b.repo,
            statusContext: 'vgate/sign-off',
            lastDeliveredAt: null,
            lastError: null,
          };
          return json(200, this.github);
        }
        if (method === 'DELETE') {
          this.githubToken = null;
          this.github = {
            configured: false,
            repo: null,
            statusContext: 'vgate/sign-off',
            lastDeliveredAt: null,
            lastError: null,
          };
          return json(204);
        }
      }

      // ---------------------------------------------------------------- stages, releases, CI identities, read tokens
      // (docs/stages.md). Reads are open to members; the writes below name their roles as the contract does. An
      // instance admin who is no member of the project holds only project.view, project.update and the members
      // permissions there (INSTANCE_ADMIN_PERMISSIONS): the ladder, releases and criteria answer 403 to them.
      const memberOnly = /^\/(stages|releases|criteria|journeys)(\/|$)/.test(rest);
      if (memberOnly && !role) return error(403, 'forbidden', 'Your role may not do this.');
      if (rest === '/stages' && method === 'GET') return json(200, this.stageLadder);
      if (rest === '/stages' && method === 'PUT') {
        if (role !== 'admin') return error(403, 'forbidden', 'Project admins only.');
        const stages = (body().stages ?? null) as Array<{
          name?: unknown;
          signOff?: Partial<Stage['signOff']>;
          requireCriteria?: unknown;
          requireJourneys?: unknown;
        }> | null;
        if (!Array.isArray(stages) || stages.length < 1 || stages.length > 10)
          return error(400, 'bad_request', 'A ladder has 1 to 10 stages.');
        const names = new Set<string>();
        const next: Stage[] = [];
        for (const st of stages) {
          const name = st.name;
          if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name))
            return error(400, 'bad_request', `Stage name ${JSON.stringify(name)} does not match the stage pattern.`);
          if (names.has(name)) return error(400, 'bad_request', `Stage ${name} appears twice.`);
          names.add(name);
          const required = st.signOff?.required ?? 0;
          const roles = st.signOff?.roles ?? [];
          if (!Number.isInteger(required) || required < 0 || required > 5)
            return error(400, 'bad_request', `Stage ${name}: required is 0 to 5.`);
          if (!Array.isArray(roles) || roles.some((r) => !['stakeholder', 'qa_lead', 'admin'].includes(r)))
            return error(400, 'bad_request', `Stage ${name}: unknown role.`);
          if (required > 0 && roles.length === 0)
            return error(400, 'bad_request', `Stage ${name}: name at least one role that may sign off.`);
          if (st.requireCriteria !== undefined && typeof st.requireCriteria !== 'boolean')
            return error(400, 'bad_request', `Stage ${name}: requireCriteria is true or false.`);
          // requireJourneys: journey names, unique, at most 50; omitted means none (the contract's default []).
          const journeys = st.requireJourneys === undefined ? [] : st.requireJourneys;
          if (
            !Array.isArray(journeys) ||
            journeys.some((j) => typeof j !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(j))
          )
            return error(400, 'bad_request', `Stage ${name}: requireJourneys lists journey names.`);
          if (new Set(journeys).size !== journeys.length)
            return error(400, 'bad_request', `Stage ${name}: requireJourneys must not repeat a journey.`);
          if (journeys.length > 50)
            return error(400, 'bad_request', `Stage ${name}: requireJourneys lists at most 50 journeys.`);
          next.push({
            name,
            signOff: { required, roles: [...new Set(roles)] },
            requireCriteria: st.requireCriteria === true,
            requireJourneys: journeys as string[],
          });
        }
        this.stageLadder = { stages: next, updatedAt: new Date().toISOString(), updatedBy: me.name };
        return json(200, this.stageLadder);
      }
      const noLadder = () =>
        error(409, 'conflict', 'This project has no stage ladder; a project admin defines one first.');
      if (rest === '/releases' && method === 'GET') {
        if (this.stageLadder.stages.length === 0) return noLadder();
        const items = [...this.releases]
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .map((r) =>
            releaseOf(r, this.stageLadder.stages, this.releaseCriteria[r.version], this.releaseJourneys[r.version]),
          );
        const limit = this.releasePageSize ?? Number(url.searchParams.get('limit') ?? 50);
        const offset = Number(url.searchParams.get('cursor') ?? 0);
        return json(200, {
          items: items.slice(offset, offset + limit),
          nextCursor: offset + limit < items.length ? String(offset + limit) : null,
        });
      }
      if (rest === '/releases' && method === 'POST')
        return error(403, 'forbidden', 'People never create releases: CI does, with a signed request.');
      const rcm = /^\/releases\/([^/]+)\/criteria$/.exec(rest);
      if (rcm && method === 'GET') {
        if (this.stageLadder.stages.length === 0) return noLadder();
        const stages = this.stageLadder.stages;
        const rec = this.releases.find((r) => r.version === decodeURIComponent(rcm[1] ?? ''));
        if (!rec) return error(404, 'not_found', 'No such release.');
        const only = url.searchParams.get('stage') ?? undefined;
        if (only !== undefined && !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(only))
          return error(400, 'bad_request', 'stage is not a stage name.');
        const ladder = releaseOf(
          rec,
          stages,
          this.releaseCriteria[rec.version],
          this.releaseJourneys[rec.version],
        ).ladder;
        // A stage named but not on the ladder is a 400; one on the ladder that the release has not reached is just
        // the criteria of that stage (200), as the server answers.
        if (only !== undefined && !stages.some((x) => x.name === only))
          return error(400, 'bad_request', `${only} is not a stage of this project's ladder.`);
        const answer = releaseCriteriaAnswer(rec, stages, ladder, this.releaseCriteria, only);
        if (this.criteriaAlwaysMet) for (const st of answer.stages) st.met = true;
        return json(200, answer);
      }
      const rjm = /^\/releases\/([^/]+)\/journeys$/.exec(rest);
      if (rjm && method === 'GET') {
        if (this.stageLadder.stages.length === 0) return noLadder();
        const stages = this.stageLadder.stages;
        const rec = this.releases.find((r) => r.version === decodeURIComponent(rjm[1] ?? ''));
        if (!rec) return error(404, 'not_found', 'No such release.');
        const only = url.searchParams.get('stage') ?? undefined;
        if (only !== undefined && !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(only))
          return error(400, 'bad_request', 'stage is not a stage name.');
        if (only !== undefined && !stages.some((x) => x.name === only))
          return error(400, 'bad_request', `${only} is not a stage of this project's ladder.`);
        const ladder = releaseOf(
          rec,
          stages,
          this.releaseCriteria[rec.version],
          this.releaseJourneys[rec.version],
        ).ladder;
        if (this.releaseJourneysOverride) return json(200, this.releaseJourneysOverride);
        const answer = releaseJourneysAnswer(rec, stages, ladder, this.releaseJourneys, only);
        if (this.journeysAlwaysMet) for (const st of answer.stages) st.met = true;
        return json(200, answer);
      }
      const rm2 = /^\/releases\/([^/]+)(\/signoffs|\/promotions)?$/.exec(rest);
      if (rm2) {
        if (this.stageLadder.stages.length === 0) return noLadder();
        const stages = this.stageLadder.stages;
        const rec = this.releases.find((r) => r.version === decodeURIComponent(rm2[1] ?? ''));
        if (!rec) return error(404, 'not_found', 'No such release.');
        if (!rm2[2] && method === 'GET')
          return json(
            200,
            releaseOf(rec, stages, this.releaseCriteria[rec.version], this.releaseJourneys[rec.version]),
          );
        if (rm2[2] === '/signoffs' && method === 'POST') {
          const b = body();
          const stage = stages.find((x) => x.name === b.stage);
          if (!stage) return error(400, 'bad_request', 'Unknown stage.');
          if (b.decision !== 'approve' && b.decision !== 'reject')
            return error(400, 'bad_request', 'decision is approve or reject.');
          const comment = typeof b.comment === 'string' ? b.comment.trim() : '';
          if (b.decision === 'reject' && !comment)
            return error(400, 'bad_request', 'A rejection needs a comment saying what must change.');
          if (!role || !stage.signOff.roles.includes(role as 'stakeholder' | 'qa_lead' | 'admin'))
            return error(403, 'forbidden', `Your role may not sign off at ${stage.name}.`);
          const status = releaseOf(
            rec,
            stages,
            this.releaseCriteria[rec.version],
            this.releaseJourneys[rec.version],
          ).ladder.find((x) => x.stage === stage.name);
          if (status?.state !== 'promoted')
            return error(409, 'conflict', `The release has not reached ${stage.name} yet.`);
          const signOff: ReleaseSignOff = {
            id: randomUUID(),
            stage: stage.name,
            user: me.name,
            role: role as 'stakeholder' | 'qa_lead' | 'admin',
            decision: b.decision,
            comment: comment || null,
            at: new Date().toISOString(),
          };
          rec.signOffs.push(signOff);
          return json(201, signOff);
        }
        if (rm2[2] === '/promotions' && method === 'POST') {
          const to = body().to;
          if (typeof to !== 'string') return error(400, 'bad_request', 'to names a stage.');
          if (!(role === 'qa_lead' || role === 'admin'))
            return error(403, 'forbidden', 'Only a QA lead or an admin promotes a release.');
          const check = checkPromotion(
            rec,
            stages,
            to,
            this.releaseCriteria[rec.version],
            this.releaseJourneys[rec.version],
          );
          if (check.kind === 'unknown') return error(400, 'bad_request', `Unknown stage ${to}.`);
          if (check.kind === 'refused')
            return json(409, {
              error: 'conflict',
              message: `The release is not eligible for ${to}.`,
              reasons: check.reasons,
            });
          if (check.kind === 'already') {
            const existing = rec.promotions.find((p) => p.stage === to);
            return json(200, {
              id: existing?.id ?? rec.id,
              stage: to,
              at: existing?.at ?? rec.createdAt,
              by: existing?.by ?? rec.createdBy,
              evidence: { runIds: existing?.runIds ?? [], signOffIds: existing?.signOffIds ?? [] },
            });
          }
          const promotion = {
            id: randomUUID(),
            stage: to,
            at: new Date().toISOString(),
            by: { type: 'user' as const, name: me.name },
            runIds: check.runIds,
            signOffIds: check.signOffIds,
          };
          rec.promotions.push(promotion);
          return json(201, {
            id: promotion.id,
            stage: to,
            at: promotion.at,
            by: promotion.by,
            evidence: { runIds: promotion.runIds, signOffIds: promotion.signOffIds },
          });
        }
      }
      if (rest === '/ci-identities') {
        if (!manage) return error(403, 'forbidden', 'Project admins only.');
        if (method === 'GET') return json(200, this.ciIdentities);
        if (method === 'POST') {
          const b = body() as unknown as Partial<CiIdentityInput>;
          if (typeof b.name !== 'string' || b.name.length < 1 || b.name.length > 100)
            return error(400, 'bad_request', 'name is 1 to 100 characters.');
          if (typeof b.issuer !== 'string' || !CI_ISSUERS.includes(b.issuer))
            return error(400, 'bad_request', `The issuer is not one the server trusts (${CI_ISSUERS.join(', ')}).`);
          if (!b.claims || typeof b.claims.repository !== 'string' || !b.claims.repository)
            return error(400, 'bad_request', 'claims.repository is required.');
          const known = this.stageLadder.stages.map((x) => x.name);
          const pushStages = b.pushStages ?? [];
          const canPromote = b.canPromote ?? [];
          if (pushStages.some((x) => !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(x)))
            return error(400, 'bad_request', 'pushStages must be stage names.');
          if (canPromote.some((x) => !known.includes(x)))
            return error(400, 'bad_request', 'canPromote must name stages of the ladder.');
          const identity: CiIdentity = {
            id: randomUUID(),
            name: b.name,
            issuer: b.issuer,
            claims: b.claims,
            pushStages,
            canCreateReleases: b.canCreateReleases === true,
            canPromote,
            createdAt: new Date().toISOString(),
            createdBy: me.name,
            lastExchangedAt: null,
          };
          this.ciIdentities.push(identity);
          return json(201, identity);
        }
      }
      const cim = /^\/ci-identities\/([^/]+)$/.exec(rest);
      if (cim && method === 'DELETE') {
        if (!manage) return error(403, 'forbidden', 'Project admins only.');
        if (!this.ciIdentities.some((x) => x.id === cim[1])) return error(404, 'not_found', 'No such CI identity.');
        this.ciIdentities = this.ciIdentities.filter((x) => x.id !== cim[1]);
        return json(204);
      }
      if (rest === '/tokens') {
        if (!manage) return error(403, 'forbidden', 'Project admins only.');
        if (method === 'GET') return json(200, this.readTokens);
        if (method === 'POST') {
          const b = body();
          const days = b.expiresInDays;
          if (typeof b.name !== 'string' || b.name.length < 1 || b.name.length > 100)
            return error(400, 'bad_request', 'name is 1 to 100 characters.');
          if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365)
            return error(400, 'bad_request', 'expiresInDays is 1 to 365.');
          // The secret is made here and handed out once; only its metadata is kept, as the server keeps a hash.
          const secret = `vgr_${createHash('sha256').update(randomUUID()).digest('base64url').slice(0, 43)}`;
          const token: ReadToken = {
            id: randomUUID(),
            name: b.name,
            role: b.role === 'auditor' ? 'auditor' : 'stakeholder',
            createdBy: me.name,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + days * 24 * 3_600_000).toISOString(),
            lastUsedAt: null,
            revokedAt: null,
          };
          this.readTokens.unshift(token);
          this.lastReadToken = secret;
          return json(201, { ...token, token: secret });
        }
      }
      const tkm = /^\/tokens\/([^/]+)$/.exec(rest);
      if (tkm && method === 'DELETE') {
        if (!manage) return error(403, 'forbidden', 'Project admins only.');
        const token = this.readTokens.find((x) => x.id === tkm[1]);
        if (!token) return error(404, 'not_found', 'No such token.');
        token.revokedAt ??= new Date().toISOString();
        return json(204);
      }

      // ---------------------------------------------------------------- agents
      const runsAgents = role === 'engineer' || role === 'qa_lead' || manage;
      if (rest === '/jobs' && method === 'GET') {
        let items = this.jobs;
        const state = url.searchParams.get('state');
        const kind = url.searchParams.get('kind');
        if (state) items = items.filter((j) => j.state === state);
        if (kind) items = items.filter((j) => j.kind === kind);
        const limit = Number(url.searchParams.get('limit') ?? 50);
        const offset = Number(url.searchParams.get('cursor') ?? 0);
        return json(200, {
          items: items.slice(offset, offset + limit),
          nextCursor: offset + limit < items.length ? String(offset + limit) : null,
        });
      }
      if (rest === '/jobs' && method === 'POST') {
        if (!runsAgents) return error(403, 'forbidden', 'Engineers, QA leads and admins queue agent jobs.');
        const b = body() as { kind?: JobKind; input?: Record<string, unknown>; budget?: JobBudget };
        if (b.kind !== 'verify-pr' && b.kind !== 'reproduce-bug') return error(400, 'bad_request', 'Unknown kind.');
        const input = b.input ?? {};
        const sha = (v: unknown) => typeof v === 'string' && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
        if (b.kind === 'verify-pr' && !(Number.isInteger(input.pullRequest) && sha(input.headSha)))
          return error(400, 'bad_request', 'input needs pullRequest and a full headSha.');
        if (b.kind === 'reproduce-bug' && !(typeof input.title === 'string' && typeof input.report === 'string'))
          return error(400, 'bad_request', 'input needs title and report.');
        const ceiling = (this.agentPolicy ?? AGENT_POLICY).defaults[b.kind];
        if (b.budget && (b.budget.maxUsd > ceiling.maxUsd || b.budget.maxMinutes > ceiling.maxMinutes))
          return error(400, 'bad_request', 'A job budget may only lower the policy default.');
        const job: Job = {
          id: randomUUID(),
          project: slug,
          kind: b.kind,
          state: 'queued',
          input,
          budget: b.budget ?? ceiling,
          attempts: 0,
          createdBy: { type: 'user', name: me.name },
          runner: null,
          createdAt: new Date().toISOString(),
          startedAt: null,
          finishedAt: null,
          leaseUntil: null,
          spentUsd: null,
          result: null,
          error: null,
        };
        this.jobs.unshift(job);
        return json(201, job);
      }
      if (rest === '/agent-policy') {
        if (!this.agentPolicy) return error(404, 'not_found', 'No agent policy.');
        if (method === 'GET') return json(200, this.agentPolicy);
        if (method === 'PUT') {
          if (!manage) return error(403, 'forbidden', 'Project admins only.');
          const b = body() as Partial<AgentPolicy>;
          if (typeof b.dailyUsdCap !== 'number' || b.dailyUsdCap < 0 || !b.defaults)
            return error(400, 'bad_request', 'dailyUsdCap and defaults are required.');
          this.agentPolicy = {
            ...this.agentPolicy,
            enabled: !!b.enabled,
            dailyUsdCap: b.dailyUsdCap,
            defaults: b.defaults,
            autoVerifyPullRequests: !!b.autoVerifyPullRequests,
            autoReproduceIncidents: !!b.autoReproduceIncidents,
          };
          return json(200, this.agentPolicy);
        }
      }
      if (rest === '/agent-stop' && method === 'POST') {
        if (!(manage || role === 'qa_lead')) return error(403, 'forbidden', 'QA leads and admins only.');
        if (!this.agentPolicy) return error(404, 'not_found', 'No agent policy.');
        const b = body() as { stopped?: boolean; reason?: string };
        if (typeof b.stopped !== 'boolean' || typeof b.reason !== 'string' || !b.reason.trim())
          return error(400, 'bad_request', 'stopped and a reason are required.');
        this.agentPolicy = {
          ...this.agentPolicy,
          stopped: b.stopped,
          stoppedReason: b.stopped ? b.reason : null,
          stoppedBy: b.stopped ? me.name : null,
        };
        return json(200, this.agentPolicy);
      }
      if (rest === '/stats' && method === 'GET')
        return json(
          200,
          statsFor(
            this.runs.map((r) => this.summary(r)),
            Number(url.searchParams.get('days') ?? 30),
          ),
        );
    }

    // ---------------------------------------------------------------- bundles (manual, session-authorised)
    m = /^\/bundles\/([^/]+)\/blobs\/([0-9a-f]{64})$/.exec(path);
    if (m && method === 'PUT') {
      // Scripted transient failures (408/429/503), each with Retry-After: 0 so the client's back-off is instant.
      const failure = this.blobFailures.shift();
      if (failure)
        return route.fulfill({
          status: failure,
          contentType: 'application/json',
          headers: { 'retry-after': '0' },
          body: JSON.stringify({
            error: failure === 408 ? 'request_timeout' : failure === 429 ? 'rate_limited' : 'unavailable',
            message: 'Busy.',
          }),
        });
      const pending = this.pending.get(m[1] ?? '');
      if (!pending) return error(404, 'not_found', 'No such pending bundle.');
      const bytes = request.postDataBuffer() ?? Buffer.alloc(0);
      const sha = createHash('sha256').update(bytes).digest('hex');
      if (sha !== m[2]) return error(400, 'bad_request', 'The bytes do not hash to the given sha256.');
      const artifact = pending.manifest.artifacts.find((a) => a.sha256 === sha);
      if (!artifact) return error(409, 'conflict', 'The manifest does not list this blob.');
      BLOBS.set(sha, { bytes, mediaType: artifact.mediaType });
      pending.missing.delete(sha);
      return json(204);
    }
    m = /^\/bundles\/([^/]+)\/complete$/.exec(path);
    if (m && method === 'POST') {
      const pending = this.pending.get(m[1] ?? '');
      if (!pending) return error(404, 'not_found', 'No such pending bundle.');
      if (pending.missing.size) return error(409, 'conflict', 'Blobs are still missing.');
      const mf = pending.manifest;
      const run: RunDetail = {
        id: randomUUID(),
        project: mf.project,
        service: mf.service ?? null,
        stage: mf.stage,
        kind: mf.kind,
        title: mf.title,
        outcome: mf.outcome,
        verdict: mf.verdict,
        summary: mf.summary,
        commit: mf.commit,
        pullRequest: null,
        ci: null,
        startedAt: mf.startedAt,
        receivedAt: new Date().toISOString(),
        finishedAt: mf.finishedAt,
        origin: { type: 'manual', user: pending.uploader.name, userId: pending.uploader.id },
        approval: 'none',
        screenshots: mf.artifacts.filter((a) => a.kind === 'screenshot').length,
        vgateVersion: mf.vgateVersion,
        build: null,
        files: mf.artifacts.map((a) => ({ ...a, role: 'artifact' as const })),
        documents: {},
        documentsTruncated: [],
        approvals: [],
        signature: { verified: false },
        consistency: [],
      };
      this.runs.unshift(run);
      pending.runId = run.id;
      return json(200, { bundleId: mf.id, state: 'complete', missing: [], runId: run.id });
    }

    // ---------------------------------------------------------------- jobs
    m = /^\/jobs\/([^/]+)(\/cancel)?$/.exec(path);
    if (m) {
      const job = this.jobs.find((j) => j.id === m?.[1]);
      const jobRole = job ? this.memberRole(me, job.project) : null;
      if (!job || (!jobRole && !admin)) return error(404, 'not_found', 'No such job.');
      if (!m[2] && method === 'GET') return json(200, job);
      if (m[2] && method === 'POST') {
        if (!(jobRole === 'engineer' || jobRole === 'qa_lead' || jobRole === 'admin' || (admin && !jobRole)))
          return error(403, 'forbidden', 'Engineers, QA leads and admins cancel agent jobs.');
        if (job.state !== 'queued' && job.state !== 'running') return error(409, 'conflict', 'The job already ended.');
        job.state = 'cancelled';
        job.finishedAt = new Date().toISOString();
        job.leaseUntil = null;
        job.error = `Cancelled by ${me.name}.`;
        return json(200, job);
      }
    }

    // ---------------------------------------------------------------- runs
    m = /^\/runs\/([^/]+)(\/.*)?$/.exec(path);
    if (m) {
      const run =
        this.runs.find((r) => r.id === m?.[1]) ??
        this.agentRuns.find((r) => r.id === m?.[1]) ??
        this.ciRuns.find((r) => r.id === m?.[1]) ??
        this.mobileRuns.find((r) => r.id === m?.[1]);
      if (!run) return error(404, 'not_found', 'No such run.');
      const rest = m[2] ?? '';
      if (rest === '' && method === 'GET') return json(200, run);
      const fm = /^\/files\/([0-9a-f]{64})$/.exec(rest);
      if (fm && method === 'GET') {
        const file = run.files.find((f) => f.sha256 === fm[1]);
        const stored = BLOBS.get(fm[1] ?? '');
        if (!file || !stored) return error(404, 'not_found', 'No such file.');
        const served = servedAs(file.mediaType);
        const download = url.searchParams.get('download') === 'true' || !served.inline;
        return route.fulfill({
          status: 200,
          body: stored.bytes,
          headers: {
            'content-type': served.contentType,
            'x-content-type-options': 'nosniff',
            'content-security-policy': "sandbox; default-src 'none'",
            ...(download ? { 'content-disposition': `attachment; filename="${file.path.split('/').pop()}"` } : {}),
          },
        });
      }
      if (rest === '/approvals' && method === 'POST') {
        const role = this.memberRole(me, run.project);
        if (!(role === 'stakeholder' || role === 'qa_lead' || role === 'admin'))
          return error(403, 'forbidden', 'Only stakeholders, QA leads and admins sign off.');
        if (run.origin.type === 'manual' && run.origin.userId === me.id)
          return error(403, 'forbidden', 'The uploader of a manual run cannot sign it off.');
        const b = body();
        const acknowledge = b.acknowledgeMissing === true;
        if (acknowledge) {
          if (!(role === 'qa_lead' || role === 'admin'))
            return error(403, 'forbidden', 'QA leads and admins acknowledge.');
          if (b.decision !== 'approve' || typeof b.comment !== 'string' || !b.comment.trim())
            return error(400, 'bad_request', 'Acknowledging needs an approval with a comment.');
          const commit = run.pullRequest?.headSha ?? run.commit.sha;
          const newer = this.runs.some(
            (r) =>
              r.kind === 'decision' &&
              r.change?.id === run.change?.id &&
              (r.pullRequest?.headSha ?? r.commit.sha) === commit &&
              r.receivedAt > run.receivedAt,
          );
          if (run.kind !== 'decision' || newer)
            return error(409, 'conflict', 'Acknowledge on the latest decision for its commit.');
        }
        const overrulesAgent = b.decision === 'approve' && run.kind === 'verification' && run.outcome === 'failed';
        if (overrulesAgent) {
          if (!(role === 'qa_lead' || role === 'admin'))
            return error(403, 'forbidden', 'Only a project admin or QA lead can overrule a failed agent verification.');
          if (typeof b.comment !== 'string' || !b.comment.trim())
            return error(
              400,
              'bad_request',
              'Say why the failed agent verification is overruled (the comment is required).',
            );
        }
        const approval: Approval = {
          id: randomUUID(),
          decision: b.decision as Approval['decision'],
          comment: (b.comment as string) ?? null,
          user: { id: me.id, name: me.name, email: me.email },
          role,
          at: new Date().toISOString(),
          ...(acknowledge ? { acknowledgesMissing: true } : {}),
        };
        run.approvals.push(approval);
        run.approval = approval.decision === 'approve' ? 'approved' : 'rejected';
        return json(201, approval);
      }
    }
    if (path === '/audit/head' && method === 'GET') {
      if (!admin) return error(403, 'forbidden', 'Instance admins only.');
      return json(200, { seq: AUDIT_HEAD.seq, hash: AUDIT_HEAD.hash });
    }
    if (path === '/audit/verify' && method === 'GET') {
      if (!admin) return error(403, 'forbidden', 'Instance admins only.');
      const seq = url.searchParams.get('seq');
      const hash = url.searchParams.get('hash');
      if ((seq === null) !== (hash === null)) return error(400, 'bad_request', 'Send seq and hash together.');
      const anchorOk = seq === null ? null : Number(seq) === AUDIT_HEAD.seq && hash === AUDIT_HEAD.hash;
      return json(200, { ok: anchorOk !== false, entries: 1284, brokenAt: null, anchorOk });
    }
    return error(404, 'not_found', `No mock for ${method} ${path}`);
  }

  /** Changes derived from the runs, by the contract's rules (state from the latest decision run and its sign-off). */
  changes(): ChangeSummary[] {
    const groups = new Map<string, RunDetail[]>();
    for (const run of this.runs) {
      const id = run.change?.id;
      if (!id) continue;
      groups.set(id, [...(groups.get(id) ?? []), run]);
    }
    const out: ChangeSummary[] = [];
    for (const [id, all] of groups) {
      const runs = [...all].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
      const last = runs.at(-1) as RunDetail;
      const { state, acceptedAt } = decisionState(runs);
      // Reworked: within one group of gate or decision runs (same kind, service and stage), a run failed or needed a
      // person and a later run of that group is on a different commit: the code changed in response.
      const judged = runs.filter((r) => r.kind === 'gate' || r.kind === 'decision');
      const redone = judged.some(
        (r, i) =>
          (r.outcome === 'failed' || r.outcome === 'attention' || (r.kind === 'decision' && r.outcome === 'neutral')) &&
          judged
            .slice(i + 1)
            .some(
              (later) =>
                later.kind === r.kind &&
                later.service === r.service &&
                later.stage === r.stage &&
                later.commit.sha !== r.commit.sha,
            ),
      );
      const needed = runs.filter(
        (r) => r.outcome === 'attention' || (r.kind === 'decision' && r.outcome === 'neutral'),
      );
      const review = needed.reduce((sum, r) => {
        const first = r.approvals[0];
        return first ? sum + (new Date(first.at).getTime() - new Date(r.receivedAt).getTime()) / 3_600_000 : sum;
      }, 0);
      const costs = runs.map((r) => r.cost?.usd).filter((v): v is number => typeof v === 'number');
      out.push({
        id,
        title: last.title,
        pullRequest: last.pullRequest ?? null,
        branch: last.commit.branch ?? null,
        state,
        firstRunAt: runs[0]?.receivedAt ?? last.receivedAt,
        lastRunAt: last.receivedAt,
        acceptedAt,
        runs: runs.length,
        reworked: redone,
        manualOnly: runs.every((r) => r.origin.type === 'manual'),
        revert: runs.some((r) => r.change?.revert === true),
        humanReviewHours: state === 'open' ? null : Math.round(review * 10) / 10,
        costUsd: costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) * 100) / 100 : null,
      });
    }
    return out.sort((a, b) => b.lastRunAt.localeCompare(a.lastRunAt));
  }

  private listRuns(params: URLSearchParams) {
    let items = this.runs.map((r) => this.summary(r));
    const eq = (key: string, get: (r: RunSummary) => string | null | undefined) => {
      const v = params.get(key);
      if (v) items = items.filter((r) => get(r) === v);
    };
    eq('service', (r) => r.service);
    eq('stage', (r) => r.stage);
    eq('kind', (r) => r.kind);
    eq('outcome', (r) => r.outcome);
    eq('branch', (r) => r.commit.branch);
    eq('origin', (r) => r.origin.type);
    eq('approval', (r) => r.approval);
    const commit = params.get('commit');
    if (commit) items = items.filter((r) => r.commit.sha?.startsWith(commit));
    const limit = Number(params.get('limit') ?? 50);
    const offset = Number(params.get('cursor') ?? 0);
    const page = items.slice(offset, offset + limit);
    return { items: page, nextCursor: offset + limit < items.length ? String(offset + limit) : null };
  }
}
