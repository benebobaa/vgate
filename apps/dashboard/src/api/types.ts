/**
 * Names for the contract's types. Everything here is an alias into src/api/schema.ts, which is generated from
 * apps/server/openapi.yaml (`bun run gen:api`); no API type is written by hand.
 */
import type { components, paths } from './schema.ts';

type S = components['schemas'];

export type ApiErrorBody = S['Error'];
export type User = S['User'];
export type Me = S['Me'];
export type Locale = S['Locale'];
export type InstanceRole = S['InstanceRole'];
export type ProjectRole = S['ProjectRole'];
export type Project = S['Project'];
export type Member = S['Member'];
export type Runner = S['Runner'];
export type BundleKind = S['BundleKind'];
export type Outcome = S['Outcome'];
export type ArtifactKind = S['ArtifactKind'];
export type BundleManifest = S['BundleManifest'];
export type BundleState = S['BundleState'];
export type RunOrigin = S['RunOrigin'];
export type RunSummary = S['RunSummary'];
export type RunPage = S['RunPage'];
export type RunFile = S['RunFile'];
export type RunDetail = S['RunDetail'];
export type Approval = S['Approval'];
export type ApprovalRequest = S['ApprovalRequest'];
export type NotificationEvent = S['NotificationEvent'];
export type NotificationRuleInput = S['NotificationRuleInput'];
export type NotificationRule = S['NotificationRule'];
export type AuditEntry = S['AuditEntry'];
export type AuditPage = S['AuditPage'];
export type Stats = S['Stats'];
export type ChangeRef = S['ChangeRef'];
export type Cost = S['Cost'];
export type ChangeSummary = S['ChangeSummary'];
export type ChangePage = S['ChangePage'];
export type ChangeDetail = S['ChangeDetail'];
export type ChangeState = ChangeSummary['state'];
export type Kpis = S['Kpis'];
export type KpiWeek = Kpis['weekly'][number];
export type Incident = S['Incident'];
export type IncidentInput = S['IncidentInput'];
export type IncidentPage = S['IncidentPage'];
export type IncidentSeverity = IncidentInput['severity'];
export type GithubIntegration = S['GithubIntegration'];
export type GithubIntegrationInput = S['GithubIntegrationInput'];
export type JobKind = S['JobKind'];
export type JobState = S['JobState'];
export type JobBudget = S['JobBudget'];
export type VerifyPrInput = S['VerifyPrInput'];
export type ReproduceBugInput = S['ReproduceBugInput'];
export type JobRequest = S['JobRequest'];
export type JobResult = S['JobResult'];
export type Job = S['Job'];
export type JobPage = S['JobPage'];
export type AgentPolicyInput = S['AgentPolicyInput'];
export type AgentPolicy = S['AgentPolicy'];
export type AgentStopRequest = Json<NonNullable<paths['/projects/{slug}/agent-stop']['post']['requestBody']>>;
export type StageName = S['StageName'];
export type SignOffRole = S['SignOffRole'];
export type SignOffPolicy = S['SignOffPolicy'];
export type Stage = S['Stage'];
export type StageInput = S['StageInput'];
export type StageLadder = S['StageLadder'];
export type StageLadderInput = S['StageLadderInput'];
export type BuildRef = S['BuildRef'];
export type CriterionState = S['CriterionState'];
export type CriteriaSummary = S['CriteriaSummary'];
export type CriterionTest = S['CriterionTest'];
export type ManualEvidence = S['ManualEvidence'];
export type Criterion = S['Criterion'];
export type CriteriaStory = S['CriteriaStory'];
export type ServiceCriteria = S['ServiceCriteria'];
export type ProjectCriteria = S['ProjectCriteria'];
export type StageCriteria = S['StageCriteria'];
export type ReleaseCriteria = S['ReleaseCriteria'];
export type JourneyContractState = S['JourneyContractState'];
export type JourneyMember = S['JourneyMember'];
export type JourneyEdge = S['JourneyEdge'];
export type JourneyRun = S['JourneyRun'];
export type ProjectJourneys = S['ProjectJourneys'];
export type StageJourney = S['StageJourney'];
export type StageJourneys = S['StageJourneys'];
export type ReleaseJourneys = S['ReleaseJourneys'];
export type Actor = S['Actor'];
export type Release = S['Release'];
export type ReleasePage = S['ReleasePage'];
export type ReleaseStageStatus = S['ReleaseStageStatus'];
export type ReleaseServiceStatus = S['ReleaseServiceStatus'];
export type ReleaseSignOff = S['ReleaseSignOff'];
export type ReleaseSignOffInput = S['ReleaseSignOffInput'];
export type StageState = ReleaseStageStatus['state'];
export type PromotionInput = S['PromotionInput'];
export type Promotion = S['Promotion'];
export type CiClaims = S['CiClaims'];
export type CiIdentity = S['CiIdentity'];
export type CiIdentityInput = S['CiIdentityInput'];
export type ReadToken = S['ReadToken'];
export type ReadTokenInput = S['ReadTokenInput'];
export type ReadTokenCreated = S['ReadTokenCreated'];
export type SetupRequest = S['SetupRequest'];
export type LoginRequest = S['LoginRequest'];
export type CreateUserRequest = S['CreateUserRequest'];
export type CreateProjectRequest = S['CreateProjectRequest'];

type Json<T> = T extends { content: { 'application/json': infer B } } ? B : never;

export type RunFilters = NonNullable<paths['/projects/{slug}/runs']['get']['parameters']['query']>;
export type OidcConfig = Json<paths['/auth/oidc']['get']['responses']['200']>;
/** The token as issued: its value is in this answer only. */
export type IssuedToken = Json<paths['/projects/{slug}/enrollment-tokens']['post']['responses']['201']>;
/** A token as listed later: never its value. */
export type EnrollmentToken = S['EnrollmentToken'];
export type AuditHead = Json<paths['/audit/head']['get']['responses']['200']>;
export type AuditVerifyQuery = NonNullable<paths['/audit/verify']['get']['parameters']['query']>;
export type AuditVerify = Json<paths['/audit/verify']['get']['responses']['200']>;
export type ChangePasswordRequest = Json<NonNullable<paths['/auth/password']['post']['requestBody']>>;
export type ResetPasswordRequest = Json<NonNullable<paths['/users/{userId}/password']['post']['requestBody']>>;
export type UpdateUserRequest = Json<NonNullable<paths['/users/{userId}']['patch']['requestBody']>>;
export type IncidentUpdate = Json<
  NonNullable<paths['/projects/{slug}/incidents/{incidentId}']['patch']['requestBody']>
>;
export type UsersList = Json<paths['/users']['get']['responses']['200']>;
export type SetupState = Json<paths['/auth/setup']['get']['responses']['200']>;
export type UpdateProfileRequest = Json<NonNullable<paths['/auth/profile']['patch']['requestBody']>>;
export type Facets = Json<paths['/projects/{slug}/facets']['get']['responses']['200']>;
