# Stage ladder and releases

A change merges once its pull request is clear (`docs/platform.md`). A **release** then climbs the project's ladder,
for example `sit → uat → production`. At every rung vgate decides from evidence whether the release may go higher.
That evidence is the same signed, deterministic kind: decision runs against the build being promoted, plus the
sign-offs the rung asks for. Nobody pastes screenshots into a Google Doc or emails "UAT passed". The CD pipeline asks
vgate, and vgate answers from the evidence.

```
release v1.4.0 (commit c0ffee…, orders sha256:aa…, payments sha256:bb…)
   sit ── decisions on sha256:aa…/bb… at stage sit: clear · sign-off: 1 QA lead ✓ ──► promoted to uat
   uat ── decisions at stage uat: clear · sign-off: 1 stakeholder ✓ ──────────────────► eligible for production
   production ── needs 2 sign-offs (admin, QA lead), distinct people ─────────────────► waiting
```

## Rules

1. **The ladder lives on the server, not in the repository.** A project admin defines the stages and what each one
   requires, in the dashboard or `PUT /projects/{slug}/stages`, and every change is audited. `vgate.yaml` is part of the
   code under review: an agent or a pull request that could edit its own promotion policy could wave itself through.
2. **A release is bound to build digests.** It names a version, the commit, and one image digest per service
   (`sha256:<64 hex>`). It never changes after it is created. A run counts for a release only when it tested that exact
   build: its `build.digest` equals the release's digest for the run's service. A run without a digest counts for no
   release.
3. **Promotion is judged from evidence, never asserted.** A release may enter stage `S[k]` (k ≥ 1) only when all of
   the following hold:
   - it was promoted to `S[k-1]`;
   - at `S[k-1]`, every service of the release is clear by the shared decision rule (`apps/server/src/decisions.ts`).
     Its decision runs on the release's digests are grouped by service. Any failure blocks, anything pending waits, a
     rejection holds, and an agent's proven regression holds (`docs/agents.md`);
   - `S[k-1]`'s sign-off policy is met;
   - if `S[k-1]` sets `requireCriteria: true`, every accepted criterion of every service of the release is proven at
     `S[k-1]` ([criteria.md](criteria.md)).

   The first stage needs no promotion: a release is on `S[0]` from the moment it is created. Its evidence there is what
   gets it to `S[1]`.

4. **Stage policy (`signOff` and `requireCriteria`).** Each stage sets:
   - `signOff.required` (0 to 5): the number of distinct people who must approve the release at that stage;
   - `signOff.roles`: who may sign off there (`stakeholder`, `qa_lead`, `admin`; at least one role when `required` > 0);
   - `requireCriteria` (boolean, default `false`): when `true`, leaving this stage also requires, for every service of
     the release, that the newest completed `gate` run of the release commit at this stage on the service's release
     digest carries
     `criteria.json` with every accepted criterion `passed` or `manual`, and that every `manual` criterion has a
     completed manual run at this stage on that digest naming it whose latest approval is `approve` by someone other
     than its uploader with no current rejection (`apps/server/src/criteria.ts`, [criteria.md](criteria.md)). Missing
     gate runs, missing `criteria.json`, `untested` criteria, or unapproved manual criteria keep the next stage
     `waiting`; a `failed` criterion makes it `blocked`.

   Each person's latest sign-off counts. A current rejection by anyone allowed blocks until that person approves again.
   A person counts once, whatever their role. A sign-off is recorded against the release at a stage, and a rejection
   needs a comment.

5. **Promotion is recorded only when eligible**, atomically (the release row is locked), and audited. A project
   `qa_lead` or `admin` may record it, and so may a CI identity allowed to promote to that stage. A request to promote
   an ineligible release is refused (409) with the reasons. Recording a promotion never changes any run, decision or
   sign-off.
6. **CI proves who it is with its own OIDC token.** GitHub Actions and GitLab CI issue an OIDC ID token to each job. A
   project admin registers a **CI identity**: the issuer plus exact claims (repository, and optionally ref, workflow and
   environment), with what it may do:
   - push to which stages;
   - create releases;
   - promote to which stages.

   The job exchanges its token, with a fresh Ed25519 public key it made for that job, for a **short-lived runner
   credential** (at most 1 hour). From then on everything is the existing signed-request path (`docs/push.md`). CI
   needs no long-lived secret, and every run records the identity's claims.

7. **Read tokens** are for scripts and CD pipelines that only need to look: a project admin creates them, scoped to one
   project, read-only, expiring in at most 365 days, and shown once. Only a hash is stored. They may call `GET`
   endpoints of that project, and nothing else.

## Configuring the ladder

```http
PUT /api/v1/projects/{slug}/stages
{ "stages": [
    { "name": "sit",        "signOff": { "required": 1, "roles": ["qa_lead", "admin"] } },
    { "name": "uat",        "signOff": { "required": 1, "roles": ["stakeholder"] }, "requireCriteria": true },
    { "name": "production", "signOff": { "required": 2, "roles": ["qa_lead", "admin"] } } ] }
```

- The ladder starts after the build: a pull request is judged before it merges (`docs/platform.md`), on its own
  builds, so its runs never carry a release's digest. Put `pr` on a ladder only if the pipeline builds the release
  image before merging.
- 1 to 10 stages, unique names (the bundle `stage` pattern `^[a-z0-9][a-z0-9_-]{0,31}$`), in ladder order. `signOff`
  defaults to `{ required: 0, roles: [] }` and `requireCriteria` defaults to `false`.
- A project with no ladder has none: release endpoints answer 409 ("this project has no stage ladder").
- The ladder can change while releases are on it. Eligibility is always computed against the ladder as it is now, and
  a release is on a stage only when every stage before it was promoted on its own, in order: the first stage from
  creation, each later one by its own promotion. Nothing is inferred from a later stage. A stage that was removed no
  longer counts. A stage added, or moved, below a promoted one must be climbed on its evidence. A promotion row left
  out of order by a reorder counts for nothing until the release is promoted there again, which replaces it. The audit
  log keeps both.
- Project admins only (403 otherwise). Audited as `stages.updated`, with the old and the new ladder.

## Releases

```http
POST /api/v1/projects/{slug}/releases            (signed runner request: an enrolled runner or a CI credential)
{ "version": "1.4.0", "commitSha": "<40 or 64 hex>", "changeId": "pr-318"?,
  "builds": [ { "service": "orders", "digest": "sha256:<64 hex>" }, ... ] }
```

- `version`: 1 to 64 characters of `[A-Za-z0-9._+-]`, starting with a letter or digit, unique per project. A second
  create with the same content answers 200 with the release. Different content answers 409.
- `builds`: 1 to 100 entries, unique services (the service-name pattern of bundles), digests `sha256:` + 64 lowercase
  hex.
- A CI credential may create releases only when its identity has `canCreateReleases`. An enrolled runner may always
  create them. People do not create releases: a release is what CI built.
- Audited as `release.created`.

`GET /projects/{slug}/releases` (paged, newest first) and `GET /projects/{slug}/releases/{version}` return the release
and its **ladder status**, one entry per stage in order:

```text
{ stage, state: promoted | eligible | blocked | waiting | not-reached,
  promotedAt?, promotedBy?: { type: user|ci, name },
  services: [{ service, digest, state: success|failure|pending, lastRunId?, reason }],   // decisions at this stage
  signOffs: [{ user, role, decision, comment, at }], signOffRequired, signOffMet,
  reasons: [string] }                                                                    // why not eligible
```

The states mean:

- `promoted`: the release is on this stage. `S[0]` is always promoted, at creation.
- `eligible`: the release may be promoted to this stage now.
- `blocked`: something failed (a decision, a regression, or a failed accepted criterion when `requireCriteria` is on),
  or someone rejected it at the previous stage.
- `waiting`: decisions, sign-offs, or required acceptance criteria evidence at the previous stage are still missing.
- `not-reached`: the stage before this one is not `promoted`.

`services` and `signOffs` always describe _this_ stage's own evidence: what it takes to leave the stage.

## Sign-off and promotion

```http
POST /api/v1/projects/{slug}/releases/{version}/signoffs     { "stage": "uat", "decision": "approve"|"reject", "comment"? }
POST /api/v1/projects/{slug}/releases/{version}/promotions   { "to": "production" }
```

- Sign-off is a person's act (session auth). The user's project role must be in the stage's `roles` (403 otherwise),
  and a reject needs a comment (400). The release must have reached the stage, meaning the stage's own state is
  `promoted` (409 otherwise). Audited as `release.signed_off`.
- Promotion may come from a person (session, project `qa_lead` or `admin`) or from a CI credential whose identity lists
  the target stage in `canPromote`. `to` must be the stage right after the release's highest promoted stage, and the
  release must be eligible for it. Otherwise the answer is 409 `{ reasons }`. Promotion is idempotent: promoting to a
  stage already reached answers 200 with the existing promotion. Audited as `release.promoted`, with the evidence
  snapshot: the run ids and sign-off ids that made it eligible.
- Eligibility, sign-off and promotion are serialized per release (`SELECT … FOR UPDATE` on the release row), so a
  rejection that commits first always wins over a promotion in flight.

## CI identities

```http
POST /api/v1/projects/{slug}/ci-identities          (project admin)
{ "name": "orders deploy pipeline",
  "issuer": "https://token.actions.githubusercontent.com",
  "claims": { "repository": "acme/orders", "ref": "refs/heads/main"?, "workflowRef": "acme/orders/.github/workflows/deploy.yml@refs/heads/main"?,
              "environment": "uat"? },
  "pushStages": ["sit", "uat"], "canCreateReleases": true, "canPromote": ["uat"] }
```

- `issuer` must be listed in the server's `VGATE_CI_OIDC_ISSUERS`. The default is
  `https://token.actions.githubusercontent.com,https://gitlab.com`; add a self-hosted GitLab there. The audience a
  token must carry is `VGATE_CI_OIDC_AUDIENCE` (default: the server's `VGATE_PUBLIC_URL`).
- Claims are matched exactly, with no patterns: `repository` against `repository` (GitHub) or `project_path` (GitLab);
  `ref` against `ref`, always a full ref (`refs/heads/main`, `refs/tags/v1`; GitLab's bare `ref` is qualified by its
  `ref_type`, and a GitLab token without a `branch` or `tag` `ref_type` carries no ref, so it never matches an identity
  that names one); `workflowRef` against `job_workflow_ref` (GitHub) or `ci_config_ref_uri` (GitLab); `environment`
  against `environment`. An omitted claim is not checked. `repository` is required.
- The repository's numeric id (GitHub `repository_id`, GitLab `project_id`) is pinned at the identity's first
  successful exchange, and a token without one never matches. A repository renamed or deleted, and another created
  under the old name, has another id, so it never matches the identity again. The id is shown on the identity.
- `canPromote` must name stages of the ladder (400). `pushStages` may name any stage, because CI's main job is pushing
  pull-request evidence (`pr`), and `pr` is rarely on the ladder.
- Admins only. Audited as `ci_identity.created` and `ci_identity.deleted`. Listed with `GET`, removed with
  `DELETE /ci-identities/{id}`.

```http
POST /api/v1/ci/token-exchange                       (no session; the body is the proof)
{ "project": "shop", "idToken": "<JWT>", "publicKey": "<base64 Ed25519 SPKI>" }
→ 200 { runnerId, keyId, expiresAt, identity: { id, name }, pushStages, canCreateReleases, canPromote }
```

The server verifies the token completely before it trusts any claim:

- The signature: RS256 or ES256 against the issuer's JWKS. The JWKS location comes from
  `<issuer>/.well-known/openid-configuration` over https only, is cached for 10 minutes, and is refetched once on an
  unknown `kid`.
- `iss`, `aud`, `exp`, `nbf` and `iat`, with at most 60 s of clock skew. A token is refused when it is older than 10
  minutes, or when its `jti` was already exchanged: each `jti` is stored until the token expires.
- The claims must match exactly one CI identity of the project. Otherwise the answer is 403, with the same message for
  "no identity" and "no match".

A replayed token, or a public key already registered, is refused before any project or identity is looked at, so
the answer never says whether some project has an identity for that repository. An unknown `kid` refetches the
issuer's keys at most once a minute.

On success it registers an **ephemeral runner** for the project: its key is the given public key, it expires at
`min(token exp + 50 min, now + 1 h)`, it is marked `ci` with the identity id and the token's claims (repository, ref,
sha, workflow, run id, actor), and it is audited as `ci_token.exchanged`. An expired ephemeral runner is refused like a
revoked one.

Bundles pushed with an ephemeral runner are accepted only for its identity's `pushStages`. Any other stage gets 422.
The run records the identity: `origin.type: ci` with the claims, shown on the run.

Nothing about ordinary runners changes. An enrolled runner keeps pushing to any stage.

## Read tokens

```http
POST   /api/v1/projects/{slug}/tokens          { "name": "deploy pipeline", "expiresInDays": 90 }   (project admin)
→ 201 { id, name, token: "vgr_<43 base64url chars>", expiresAt }     (the token is shown once)
GET    /api/v1/projects/{slug}/tokens          → [{ id, name, createdBy, createdAt, expiresAt, lastUsedAt, revokedAt }]
DELETE /api/v1/projects/{slug}/tokens/{id}     → revoked
```

- A token is sent as `Authorization: Bearer vgr_…` and acts as a read-only `stakeholder` of that one project, on
  `GET` requests only. Any other method, any other project, or any instance-level route answers 403. An expired or
  revoked token is a 401.
- Only `sha256(token)` is stored, and comparisons are constant time. `lastUsedAt` is updated at most once a minute.
  Audited as `read_token.created` and `read_token.revoked`.

## The CLI

```sh
vgate release create --version 1.4.0 --build orders=sha256:aa… --build payments=sha256:bb… [--commit <sha>] [--change pr-318]
vgate promote --release 1.4.0 --to uat --check   # exit 0 eligible or already promoted, 1 not eligible (reasons printed), 3 unreachable
vgate promote --release 1.4.0 --to uat           # records the promotion when eligible
vgate push --oidc github|gitlab ...              # and release/promote: exchange the job's OIDC token for a CI credential first
```

- `--oidc github` gets the token from `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, with the
  audience from `--audience` or `VGATE_OIDC_AUDIENCE`, default the server URL. `--oidc gitlab` reads the
  `VGATE_ID_TOKEN` variable, which the pipeline declares under `id_tokens:`. The ephemeral key lives only in memory.
- `promote --check` and the `GET`s accept `VGATE_READ_TOKEN`. Writes need a runner credential (enrolled or `--oidc`) or
  a person in the dashboard.
- The pipeline deploys only after `vgate promote` exits 0. `vgate` never deploys anything itself.

## The dashboard

- **Releases**: a list with a ladder strip per release, and a release detail page showing each stage's services
  (latest decision per digest, linked to the run), its sign-offs, the reasons it is waiting or blocked, sign-off
  buttons for allowed roles, and Promote for `qa_lead` and `admin` when it is eligible.
- **Settings → Stages** (admin): a ladder editor with the sign-off policy per stage.
- **Settings → CI identities** and **Settings → Read tokens** (admin).
- All screens in Bahasa Indonesia and English, accessible (axe), and usable on a phone.

## Not in M2c

- Statuses per stage on GitHub (`vgate/stage-uat`).
- Promotion webhooks to CD systems (Argo CD, Spinnaker).
- Automatic rollback.
- Stage-specific environments for the sealed gate. A stage's runs come from whatever pipeline ran them against that
  stage's environment (M5 journeys use them).
