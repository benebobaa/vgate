# Architecture: the vgate platform

vgate started as a CLI: a deterministic judge that runs in CI and answers every pull request with one verdict. The
platform puts a self-hosted server and dashboard around that judge, so a team can replace manual QA execution end to
end: agents (Claude Code, Codex, any harness) write and run the tests, vgate judges, and the evidence that used to be
screenshots pasted into a shared document and mailed to stakeholders lives in one place, signed, searchable and signed
off there.

The target is a team that today needs ten people testing by hand and tomorrow needs one: a QA lead who owns intent
(acceptance criteria), judgement (exploratory testing, risky releases) and the quality numbers, while agents and
vgate do the execution.

## Principles

1. **The CLI stays the judge.** Every verdict is computed by `vgate` on a runner, deterministically, from policy read
   from trunk. The server stores, verifies, shows and records human decisions. It never computes or edits a verdict,
   and no model takes part in one.
2. **Evidence is signed by the judge, not uploaded by anyone.** A runner is enrolled once with its own Ed25519 key; it
   signs the manifest of every bundle it pushes, and the manifest binds every file by its SHA-256. The server rejects
   an unsigned bundle, an unknown or revoked key, or a file whose content does not match. An API token alone is never
   enough to create automated evidence: the code a pull request runs could hold one.
3. **Manual evidence is allowed, and labelled.** During the transition people still test some things by hand. A
   manual result is stored like any other but marked _manual_ everywhere, can never be approved by the person who
   uploaded it, and its share is a headline number that should fall every month.
4. **Self-hosted first.** One `docker compose up`: the server (API + dashboard), Postgres and S3-compatible storage
   (MinIO, or the company's own S3). Screenshots contain customer data; regulated teams (banks, fintech, health) keep
   it on their own infrastructure.
5. **Every human decision is on the record.** Sign-offs, role changes, runner enrolments and revocations go into an
   append-only, hash-chained audit log that can be verified end to end and exported for an audit.
6. **Bilingual.** The dashboard and stakeholder notifications speak Bahasa Indonesia and English from the first
   release.
7. **Open core.** The CLI, server and dashboard are Apache-2.0. Enterprise needs (SAML, SCIM, fine-grained roles,
   long audit retention, compliance exports) are the paid edition. Nothing that decides whether a change is safe is
   ever behind the paid edition.

## Components

```
┌─ Dashboard ───── React SPA, served by the server: projects, runs, evidence gallery, sign-off, audit, stats, ID/EN
├─ Server ──────── HTTP API (apps/server/openapi.yaml), Postgres, blob storage (filesystem or S3/MinIO),
│                  signature verification, sessions + OIDC, notifications (Slack, email, webhook), audit chain
├─ Runners ─────── wherever vgate runs today (CI jobs, self-hosted workers): `vgate runner enroll` once, then
│                  `vgate push` after gate / guard / decide / resources / mutate / smoke / canary
└─ vgate CLI ───── the judge, unchanged; also works without any server
```

Repository layout (one repository, one version, one release):

| Path                 | What                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `packages/schema/`   | The evidence-bundle contract (`vgate.bundle/1`): types and validation, no dependencies            |
| `apps/server/`       | The server: its own `package.json` and lockfile, so the CLI's runtime never installs its packages |
| `apps/dashboard/`    | The dashboard: its own `package.json`; built into static files the server serves                  |
| `deploy/`            | `docker-compose.yml` and the server image's configuration for self-hosting                        |
| `cli/push.ts` et al. | `vgate push`, `vgate runner enroll / status`                                                      |

`packages/schema` is part of the CLI runtime (everything under `packages/` is), so it must stay free of dependencies.

## The evidence bundle

A bundle is what one `vgate` command proved about one service at one commit: its manifest (`vgate.bundle/1`,
`packages/schema/bundle.ts`) plus files. Files are content-addressed blobs: a screenshot that did not change between
two runs is stored once.

- `documents`: vgate's own JSON evidence (`verdict.json`, `guard.json`, `decision.json`, `resources.json`, ...),
  parsed by the server and the dashboard.
- `artifacts`: everything else a person looks at: screenshots, videos, Playwright traces, logs, JUnit, HTML reports.

The manifest says what the evidence concluded (`outcome` plus the raw verdict), where it ran (stage, commit, branch,
pull request, CI run), and binds every file by SHA-256 and size. The runner signs the manifest's canonical JSON
(`vgate.signature/1`, Ed25519). The server cross-checks that each document's own verdict matches the manifest's.

### Upload protocol

1. `POST /api/v1/bundles` with the signed manifest. The server verifies the signature against the enrolled runner
   key named by `keyId`, checks the manifest belongs to that runner's project, stores it as _pending_, and answers
   with the blobs it does not have yet.
2. `PUT /api/v1/bundles/{id}/blobs/{sha256}` for each missing blob. Accepted only if the pending manifest lists that
   hash, and only if the bytes hash to it. No other credential is needed: the signed manifest already authorised
   exactly these bytes.
3. `POST /api/v1/bundles/{id}/complete`. When every blob is present the bundle becomes a run, visible in the
   dashboard; notifications fire.

Re-sending a bundle with the same id and the same manifest is idempotent; the same id with a different manifest is a
conflict. A pending bundle not completed within 24 hours is discarded.

Manual runs use the same three steps, authenticated by the uploader's session instead of a runner signature.

The concurrency of this protocol (proof of possession per project under content-addressed dedup, the garbage
collector, crashes at any point) and of the sign-in rate limit is model-checked with TLA+ in CI, each model proven
able to fail: [formal.md](formal.md).

## Data model (Postgres)

| Table                | Holds                                                                                                 |
| -------------------- | ----------------------------------------------------------------------------------------------------- |
| `users`              | email, name, password hash (scrypt; null for OIDC-only users), OIDC subject, instance role, disabled  |
| `sessions`           | hashed session token, user, expiry, CSRF token                                                        |
| `projects`           | slug, name, repository URL                                                                            |
| `project_members`    | user, project, role: `admin`, `qa_lead`, `engineer`, `stakeholder`                                    |
| `enrollment_tokens`  | hashed one-time token, project, issuer, expiry, used at                                               |
| `runners`            | project, name, key id, Ed25519 public key, enrolled by, revoked at, last seen                         |
| `bundles`            | manifest (jsonb), signature, runner or uploader, state (`pending` / `complete`), timestamps           |
| `blobs`              | sha256, size, storage key                                                                             |
| `runs`               | one per completed bundle: project, service, stage, kind, outcome, verdict, commit, branch, PR, origin |
| `run_files`          | run, path, sha256, size, media type, role (`document` / `artifact`), artifact kind                    |
| `approvals`          | run, decision (`approve` / `reject`), comment, user, at                                               |
| `audit_log`          | sequence, at, actor, action, target, details, previous hash, hash                                     |
| `notification_rules` | project, channel (`slack` / `email` / `webhook`), target, events, secret                              |

Roles: `admin` manages the project (members, runners, notifications); `qa_lead` also issues enrolment tokens and
signs off; `stakeholder` views and signs off; `engineer` views and uploads manual runs. An instance admin
(`users.role = admin`) creates projects and users. Nobody signs off a run they uploaded themselves.

## Security model

- **Sessions**: an opaque random token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` behind HTTPS), stored hashed;
  every state-changing request made with a session also carries the session's CSRF token in `X-Vgate-CSRF`.
- **Passwords**: scrypt with a per-user salt; login is rate-limited per account and per address.
- **OIDC** (Google Workspace, GitLab, GitHub, Keycloak, Azure AD): authorisation code flow with PKCE; users matched
  by verified email, optionally restricted to allowed domains.
- **Runners**: Ed25519 only; the private key never leaves the runner. Enrolment tokens are single-use and expire.
  Revoking a runner rejects every later bundle signed with its key; runs it pushed before stay, marked as from a
  revoked runner.
- **Files**: served only to project members. The media type a pusher records is a claim, never trusted for
  rendering: a file is shown inline only when its type is on a short allowlist (raster images, MP4/WebM video, plain
  text, JSON; `servedAs` in packages/schema/bundle.ts); everything else, HTML, SVG and XML included, is served as an
  `application/octet-stream` attachment. Every file response carries `nosniff` and
  `Content-Security-Policy: sandbox; default-src 'none'`. The dashboard renders evidence text as text, never as HTML.
  A separate, cookieless origin for files (`VGATE_FILES_URL`) is planned for M2.
- **Notifications**: outgoing webhooks only to `http(s)` URLs that do not resolve to loopback, link-local or private
  ranges unless the instance allows it (`VGATE_ALLOW_PRIVATE_WEBHOOKS=1`), each signed with its rule's secret.
- **Audit**: each entry's hash covers its content and the previous entry's hash; `GET /api/v1/audit/verify`
  recomputes the chain. The head can be anchored outside the server (`vgate audit anchor`, optionally RFC 3161
  time-stamped) and verified against it; a run's evidence can be re-checked from its signatures (`vgate evidence
verify`) and a change's history read as a trust receipt. See [trust.md](trust.md).

## Milestones

| Milestone                            | Delivers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M1 Evidence hub**                  | schema, server (auth, projects, members, runners, signed bundles, runs, files, sign-off, manual runs, audit, notifications, stats), dashboard (ID/EN), `vgate push` / `runner enroll`, compose, docs                                                                                                                                                                                                                                                                                           |
| **M2a Proof and measurement**        | TLA+ models of the server's own bundle/upload/GC protocol and login rate limit, proven able to fail, in CI (`vgate formal`); dogfooding (vgate's CI pushes its own evidence to a throwaway vgate server); changes and the five KPIs (accepted changes, human review per change, rework, reverts and escaped defects, agent cost per accepted change); incidents; sign-off as a GitHub check (`vgate/sign-off`)                                                                                 |
| **M2b Agent runners**                | `vgate runner serve`: the team's own agents (Claude Code, Codex, any harness) take jobs from the server in sandboxes, under spend limits: an independent verifier per pull request, bug reproduction from a report, feedback triage into fix pull requests, post-release fuzzing, an hourly side-effect audit; every result signed evidence                                                                                                                                                    |
| **M2c Stage ladder**                 | `stages:` in vgate.yaml (PR → SIT → UAT → production, configurable), releases bound to a build digest, `vgate promote`, sign-off policy per stage, CI OIDC identities, read tokens for CI                                                                                                                                                                                                                                                                                                      |
| **M3 Mobile**                        | `mobile:` services: Maestro flows on Android emulators (Linux) and iOS simulators (macOS), screenshots, crash/ANR, accessibility; Appium behind the same interface later                                                                                                                                                                                                                                                                                                                       |
| **M4 Acceptance criteria**           | criteria files in the repo (Given/When/Then, linked to tickets; draft vs human-accepted), proven only by a test that passed in the same run, the guard on criteria (`criteria-changed`), `criteria.json` evidence bound to the gate verdict, per-release and per-stage criteria reports with a print view, `requireCriteria` stage policy, a spreadsheet (CSV/XLSX) / TestRail importer that drafts criteria and an agent skill that drafts their tests ([criteria.md](criteria.md))           |
| **M5 Cross-service journeys**        | flows across several services (checkout → payment → ledger → notification) with one verdict per journey: sealed per pull request, against the real shared environment at a stage gate ([journeys.md](journeys.md))                                                                                                                                                                                                                                                                             |
| **M6 Legacy and third parties**      | catalog kinds for SOAP/XML, ISO 8583, ISO 20022, IBM MQ / JMS, SFTP drop folders and fixed-width/CSV batch files; record-and-replay from a test environment into stub contracts; daily drift against the provider                                                                                                                                                                                                                                                                              |
| **M7 Data, non-functional, catalog** | ledger and reconciliation invariants after batch jobs (also read-only in production), load in the gate, DAST (OWASP ZAP), Firefox and WebKit; catalog breadth with an assertion helper each: Valkey, ActiveMQ (Artemis/Classic: AMQP 1.0, STOMP, OpenWire), IBM MQ, NATS/JetStream, Pulsar, Redis Streams, Google Pub/Sub and Azure Service Bus emulators, MariaDB, SQL Server, Oracle, Elasticsearch/OpenSearch, ClickHouse, Cassandra/ScyllaDB, Memcached, LDAP, Vault, SFTP/FTP, gRPC stubs |
| **M8 Physical world (opt-in)**       | hardware in the loop for teams that need it, opt-in at stage gates: real Android phones attached to the gate's machine (locked, restored, never wiped; [mobile.md](mobile.md)), OTP by SMS from a sealed `sms-sink` and from test SIMs behind `vgate sim-agent` ([otp.md](otp.md)), payment terminals and ATMs played at the ISO 8583 level ([terminals.md](terminals.md)); a paid device-farm adapter waits for a design partner                                                              |

The goal is that no test is executed by hand: every kind of system a team ships or depends on has an automated way to
be exercised and judged, and people decide intent and sign off. What stays human is judgement (is this the right
product, does it feel right), reviewing what exploratory agents find, and, until M8, the physical world. M8's payment
terminals and ATMs, played at the ISO 8583 level against a service that is itself a host, are in
[terminals.md](terminals.md).

What the app writes to its own logs is judged too: the gate captures the app container's output, fails on a card
number, a credential or a seeded secret in it, and checks a declared log contract ([logs.md](logs.md)).

Every protocol simulator and journey is built and verified against invented reference systems (a fictional shop, a
fictional core banking simulator), never against or with material from a real company.

Each milestone is verified the same way vgate is: reference products we build (invented services only), field trials
on open-source repositories, then design partners in their own installations.
