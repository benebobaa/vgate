/** Every endpoint the dashboard uses, typed from the contract (src/api/schema.ts). */
import { request } from './client.ts';
import type {
  AgentPolicy,
  AgentPolicyInput,
  AgentStopRequest,
  CiIdentity,
  CiIdentityInput,
  ProjectCriteria,
  TrustReceipt,
  ProjectJourneys,
  Promotion,
  ReadToken,
  ReadTokenCreated,
  ReadTokenInput,
  Release,
  ReleaseCriteria,
  ReleaseJourneys,
  ReleasePage,
  ReleaseSignOff,
  ReleaseSignOffInput,
  StageLadder,
  StageLadderInput,
  Job,
  JobKind,
  JobPage,
  JobRequest,
  JobState,
  ChangeDetail,
  ChangePage,
  ChangeState,
  GithubIntegration,
  GithubIntegrationInput,
  Incident,
  IncidentInput,
  IncidentPage,
  IncidentUpdate,
  Kpis,
  Approval,
  ApprovalRequest,
  AuditHead,
  AuditPage,
  AuditVerify,
  AuditVerifyQuery,
  BundleManifest,
  BundleState,
  ChangePasswordRequest,
  CreateProjectRequest,
  CreateUserRequest,
  EnrollmentToken,
  IssuedToken,
  Facets,
  LoginRequest,
  Me,
  Member,
  NotificationRule,
  NotificationRuleInput,
  OidcConfig,
  Project,
  ProjectRole,
  ResetPasswordRequest,
  RunDetail,
  RunFilters,
  RunPage,
  Runner,
  SetupRequest,
  SetupState,
  Stats,
  UpdateProfileRequest,
  UpdateUserRequest,
  User,
  UsersList,
} from './types.ts';

const seg = encodeURIComponent;

export const api = {
  // auth
  me: () => request<Me>('/auth/me'),
  setupState: () => request<SetupState>('/auth/setup'),
  updateProfile: (body: UpdateProfileRequest) => request<Me>('/auth/profile', { method: 'PATCH', json: body }),
  setup: (body: SetupRequest) => request<Me>('/auth/setup', { method: 'POST', json: body }),
  login: (body: LoginRequest) => request<Me>('/auth/login', { method: 'POST', json: body }),
  logout: () => request<void>('/auth/logout', { method: 'POST' }),
  changePassword: (body: ChangePasswordRequest) => request<void>('/auth/password', { method: 'POST', json: body }),
  oidc: () => request<OidcConfig>('/auth/oidc'),

  // users
  users: () => request<UsersList>('/users'),
  userByEmail: (email: string) => request<UsersList>('/users', { query: { email } }),
  createUser: (body: CreateUserRequest) => request<User>('/users', { method: 'POST', json: body }),
  resetPassword: (id: string, body: ResetPasswordRequest) =>
    request<User>(`/users/${seg(id)}/password`, { method: 'POST', json: body }),
  updateUser: (id: string, body: UpdateUserRequest) =>
    request<User>(`/users/${seg(id)}`, { method: 'PATCH', json: body }),

  // projects
  projects: () => request<{ items: Project[] }>('/projects'),
  project: (slug: string) => request<Project>(`/projects/${seg(slug)}`),
  createProject: (body: CreateProjectRequest) => request<Project>('/projects', { method: 'POST', json: body }),
  facets: (slug: string) => request<Facets>(`/projects/${seg(slug)}/facets`),
  members: (slug: string) => request<{ items: Member[] }>(`/projects/${seg(slug)}/members`),
  setMember: (slug: string, userId: string, role: ProjectRole) =>
    request<Member>(`/projects/${seg(slug)}/members/${seg(userId)}`, { method: 'PUT', json: { role } }),
  removeMember: (slug: string, userId: string) =>
    request<void>(`/projects/${seg(slug)}/members/${seg(userId)}`, { method: 'DELETE' }),

  // runners
  issueToken: (slug: string, expiresInMinutes?: number) =>
    request<IssuedToken>(`/projects/${seg(slug)}/enrollment-tokens`, {
      method: 'POST',
      json: expiresInMinutes ? { expiresInMinutes } : {},
    }),
  enrollmentTokens: (slug: string) => request<{ items: EnrollmentToken[] }>(`/projects/${seg(slug)}/enrollment-tokens`),
  revokeEnrollmentToken: (slug: string, tokenId: string) =>
    request<void>(`/projects/${seg(slug)}/enrollment-tokens/${seg(tokenId)}`, { method: 'DELETE' }),
  runners: (slug: string) => request<{ items: Runner[] }>(`/projects/${seg(slug)}/runners`),
  revokeRunner: (slug: string, runnerId: string) =>
    request<void>(`/projects/${seg(slug)}/runners/${seg(runnerId)}`, { method: 'DELETE' }),

  // runs
  runs: (slug: string, filters: RunFilters) => request<RunPage>(`/projects/${seg(slug)}/runs`, { query: filters }),
  run: (runId: string) => request<RunDetail>(`/runs/${seg(runId)}`),
  approve: (runId: string, body: ApprovalRequest) =>
    request<Approval>(`/runs/${seg(runId)}/approvals`, { method: 'POST', json: body }),

  // manual bundles (blobs go through putBlob in client.ts for progress)
  createManualBundle: (slug: string, manifest: BundleManifest) =>
    request<BundleState>(`/projects/${seg(slug)}/manual-bundles`, { method: 'POST', json: manifest }),
  completeBundle: (bundleId: string) => request<BundleState>(`/bundles/${seg(bundleId)}/complete`, { method: 'POST' }),

  // notifications
  notifications: (slug: string) => request<{ items: NotificationRule[] }>(`/projects/${seg(slug)}/notifications`),
  createNotification: (slug: string, body: NotificationRuleInput) =>
    request<NotificationRule>(`/projects/${seg(slug)}/notifications`, { method: 'POST', json: body }),
  deleteNotification: (slug: string, ruleId: string) =>
    request<void>(`/projects/${seg(slug)}/notifications/${seg(ruleId)}`, { method: 'DELETE' }),

  // audit & stats
  audit: (slug: string, cursor?: string) =>
    request<AuditPage>(`/projects/${seg(slug)}/audit`, { query: { cursor, limit: 50 } }),
  auditHead: () => request<AuditHead>('/audit/head'),
  verifyAudit: (anchor?: AuditVerifyQuery) => request<AuditVerify>('/audit/verify', { query: anchor }),
  changes: (slug: string, query: { state?: ChangeState; cursor?: string; limit?: number } = {}) =>
    request<ChangePage>(`/projects/${seg(slug)}/changes`, { query }),
  change: (slug: string, changeId: string) => request<ChangeDetail>(`/projects/${seg(slug)}/changes/${seg(changeId)}`),
  receipt: (slug: string, changeId: string) =>
    request<TrustReceipt>(`/projects/${seg(slug)}/changes/${seg(changeId)}/receipt`),
  kpis: (slug: string, days = 30) => request<Kpis>(`/projects/${seg(slug)}/kpis`, { query: { days } }),
  incidents: (slug: string, cursor?: string) =>
    request<IncidentPage>(`/projects/${seg(slug)}/incidents`, { query: { cursor, limit: 50 } }),
  createIncident: (slug: string, body: IncidentInput) =>
    request<Incident>(`/projects/${seg(slug)}/incidents`, { method: 'POST', json: body }),
  updateIncident: (slug: string, incidentId: string, body: IncidentUpdate) =>
    request<Incident>(`/projects/${seg(slug)}/incidents/${seg(incidentId)}`, { method: 'PATCH', json: body }),
  github: (slug: string) => request<GithubIntegration>(`/projects/${seg(slug)}/integrations/github`),
  configureGithub: (slug: string, body: GithubIntegrationInput) =>
    request<GithubIntegration>(`/projects/${seg(slug)}/integrations/github`, { method: 'PUT', json: body }),
  removeGithub: (slug: string) => request<void>(`/projects/${seg(slug)}/integrations/github`, { method: 'DELETE' }),
  // agents (docs/agents.md)
  jobs: (slug: string, query: { state?: JobState; kind?: JobKind; cursor?: string; limit?: number } = {}) =>
    request<JobPage>(`/projects/${seg(slug)}/jobs`, { query }),
  job: (jobId: string) => request<Job>(`/jobs/${seg(jobId)}`),
  createJob: (slug: string, body: JobRequest) =>
    request<Job>(`/projects/${seg(slug)}/jobs`, { method: 'POST', json: body }),
  cancelJob: (jobId: string) => request<Job>(`/jobs/${seg(jobId)}/cancel`, { method: 'POST' }),
  agentPolicy: (slug: string) => request<AgentPolicy>(`/projects/${seg(slug)}/agent-policy`),
  setAgentPolicy: (slug: string, body: AgentPolicyInput) =>
    request<AgentPolicy>(`/projects/${seg(slug)}/agent-policy`, { method: 'PUT', json: body }),
  agentStop: (slug: string, body: AgentStopRequest) =>
    request<AgentPolicy>(`/projects/${seg(slug)}/agent-stop`, { method: 'POST', json: body }),
  // stage ladder, releases, CI identities and read tokens (docs/stages.md)
  stages: (slug: string) => request<StageLadder>(`/projects/${seg(slug)}/stages`),
  setStages: (slug: string, body: StageLadderInput) =>
    request<StageLadder>(`/projects/${seg(slug)}/stages`, { method: 'PUT', json: body }),
  releases: (slug: string, query: { cursor?: string; limit?: number } = {}) =>
    request<ReleasePage>(`/projects/${seg(slug)}/releases`, { query }),
  release: (slug: string, version: string) => request<Release>(`/projects/${seg(slug)}/releases/${seg(version)}`),
  signOffRelease: (slug: string, version: string, body: ReleaseSignOffInput) =>
    request<ReleaseSignOff>(`/projects/${seg(slug)}/releases/${seg(version)}/signoffs`, {
      method: 'POST',
      json: body,
    }),
  promoteRelease: (slug: string, version: string, to: string) =>
    request<Promotion>(`/projects/${seg(slug)}/releases/${seg(version)}/promotions`, {
      method: 'POST',
      json: { to },
    }),
  // acceptance criteria (docs/criteria.md)
  criteria: (slug: string, query: { branch?: string; service?: string } = {}) =>
    request<ProjectCriteria>(`/projects/${seg(slug)}/criteria`, { query }),
  releaseCriteria: (slug: string, version: string, query: { stage?: string } = {}) =>
    request<ReleaseCriteria>(`/projects/${seg(slug)}/releases/${seg(version)}/criteria`, { query }),
  // cross-service journeys (docs/journeys.md)
  journeys: (slug: string, query: { branch?: string } = {}) =>
    request<ProjectJourneys>(`/projects/${seg(slug)}/journeys`, { query }),
  releaseJourneys: (slug: string, version: string, query: { stage?: string } = {}) =>
    request<ReleaseJourneys>(`/projects/${seg(slug)}/releases/${seg(version)}/journeys`, { query }),
  ciIdentities: (slug: string) => request<CiIdentity[]>(`/projects/${seg(slug)}/ci-identities`),
  createCiIdentity: (slug: string, body: CiIdentityInput) =>
    request<CiIdentity>(`/projects/${seg(slug)}/ci-identities`, { method: 'POST', json: body }),
  deleteCiIdentity: (slug: string, identityId: string) =>
    request<void>(`/projects/${seg(slug)}/ci-identities/${seg(identityId)}`, { method: 'DELETE' }),
  readTokens: (slug: string) => request<ReadToken[]>(`/projects/${seg(slug)}/tokens`),
  createReadToken: (slug: string, body: ReadTokenInput) =>
    request<ReadTokenCreated>(`/projects/${seg(slug)}/tokens`, { method: 'POST', json: body }),
  revokeReadToken: (slug: string, tokenId: string) =>
    request<void>(`/projects/${seg(slug)}/tokens/${seg(tokenId)}`, { method: 'DELETE' }),
  stats: (slug: string, days = 30) => request<Stats>(`/projects/${seg(slug)}/stats`, { query: { days } }),
};

/** Query keys, so invalidation after a mutation names exactly what changed. */
export const keys = {
  me: ['me'] as const,
  oidc: ['oidc'] as const,
  setup: ['setup'] as const,
  facets: (slug: string) => ['project', slug, 'facets'] as const,
  users: ['users'] as const,
  projects: ['projects'] as const,
  project: (slug: string) => ['project', slug] as const,
  members: (slug: string) => ['project', slug, 'members'] as const,
  runners: (slug: string) => ['project', slug, 'runners'] as const,
  tokens: (slug: string) => ['project', slug, 'enrollment-tokens'] as const,
  auditHead: ['audit-head'] as const,
  runs: (slug: string, filters?: RunFilters) => ['project', slug, 'runs', filters ?? {}] as const,
  run: (runId: string) => ['run', runId] as const,
  notifications: (slug: string) => ['project', slug, 'notifications'] as const,
  audit: (slug: string) => ['project', slug, 'audit'] as const,
  stats: (slug: string, days: number) => ['project', slug, 'stats', days] as const,
  kpis: (slug: string, days: number) => ['project', slug, 'kpis', days] as const,
  changes: (slug: string, state?: string) => ['project', slug, 'changes', state ?? 'all'] as const,
  change: (slug: string, changeId: string) => ['project', slug, 'change', changeId] as const,
  receipt: (slug: string, changeId: string) => ['project', slug, 'change', changeId, 'receipt'] as const,
  incidents: (slug: string) => ['project', slug, 'incidents'] as const,
  github: (slug: string) => ['project', slug, 'github'] as const,
  jobs: (slug: string, filters?: { state?: string; kind?: string }) =>
    ['project', slug, 'jobs', filters ?? {}] as const,
  job: (jobId: string) => ['job', jobId] as const,
  agentPolicy: (slug: string) => ['project', slug, 'agent-policy'] as const,
  stages: (slug: string) => ['project', slug, 'stages'] as const,
  releases: (slug: string) => ['project', slug, 'releases'] as const,
  release: (slug: string, version: string) => ['project', slug, 'release', version] as const,
  criteria: (slug: string, branch: string, service: string) => ['project', slug, 'criteria', branch, service] as const,
  releaseCriteria: (slug: string, version: string, stage: string) =>
    ['project', slug, 'release', version, 'criteria', stage] as const,
  journeys: (slug: string, branch: string) => ['project', slug, 'journeys', branch] as const,
  releaseJourneys: (slug: string, version: string, stage: string) =>
    ['project', slug, 'release', version, 'journeys', stage] as const,
  ciIdentities: (slug: string) => ['project', slug, 'ci-identities'] as const,
  readTokens: (slug: string) => ['project', slug, 'read-tokens'] as const,
};
