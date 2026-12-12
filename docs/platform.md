# Self-hosting the vgate platform

The vgate CLI judges every change on its own. The platform adds the place where a team sees and signs off what the
judge proved: a server and a dashboard, on your own infrastructure. Runners (your CI jobs) push signed evidence to it;
stakeholders open a link, look at the screenshots and the verdict, and approve or reject there. The thread of
screenshots pasted into a shared document and mailed around goes away.

The design is in [architecture-platform.md](architecture-platform.md); this page is how to run it.

## What you run

| Part     | What it is                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------- |
| server   | one container: the HTTP API and the dashboard (`apps/server/Dockerfile`)                       |
| Postgres | the server's database: users, projects, runs, sign-offs, the audit chain                       |
| storage  | the evidence files: a local volume by default, or any S3-compatible store (`VGATE_STORAGE=s3`) |
| a proxy  | yours (nginx, Caddy, Traefik, a load balancer): TLS in front of the server                     |

Evidence screenshots can show customer data. Keep the server, the database and the storage inside the network and
the jurisdiction your data must stay in.

## Install

Requirements: Docker with Compose 2.24 or newer, a host name with TLS in front of it.

```sh
git clone https://github.com/benebobaa/vgate.git && cd vgate/deploy
cp .env.example .env
# edit .env: VGATE_PUBLIC_URL, and POSTGRES_PASSWORD (letters and digits: openssl rand -hex 24)
docker compose up -d --build
docker compose ps        # server healthy
```

The server listens on `127.0.0.1:8080` (`VGATE_BIND`, `VGATE_PORT`): point your proxy at it and keep
`VGATE_TRUST_PROXY=1` so the sign-in rate limit sees real client addresses. Without a proxy in front, set
`VGATE_TRUST_PROXY=` (empty): a client could otherwise claim any address.

The container runs as an unprivileged user with a read-only root filesystem and no capabilities; it writes only to
the `vgate-data` volume and `/tmp`.

Open `VGATE_PUBLIC_URL`. The first visit asks for the first administrator's account; once someone has created it,
that page is gone.

## First project

1. **Create the project** (Projects → New): a short slug, e.g. `shop`.
2. **Add people** (Project settings → Members). An instance administrator creates accounts (Administration → Users);
   with single sign-on, people sign in with their company account once they have one.

   | Role          | Can                                                                  |
   | ------------- | -------------------------------------------------------------------- |
   | `admin`       | everything in the project: members, runners, notifications, sign-off |
   | `qa_lead`     | issue runner tokens, revoke runners, sign off, read the audit log    |
   | `engineer`    | see everything, upload manual results                                |
   | `stakeholder` | see everything, sign off                                             |
   | `auditor`     | read runs, evidence, receipts and the audit log; sign off nothing    |

   Nobody can sign off a manual result they uploaded themselves.

3. **Enrol a runner** (Project settings → Runners → New token). The token is shown once and works once. Pass it in
   the environment or on standard input, not as a flag (a flag shows in `ps` and shell history):

   ```sh
   # For CI (the usual case): store nothing here, print the secrets to put in the CI's secret store
   VGATE_ENROLL_TOKEN=<token> vgate runner enroll --server https://vgate.example.test --name ci --print-env
   # A dedicated machine: stores the key in ~/.config/vgate/runners (0600)
   vgate runner enroll --server https://vgate.example.test --token-stdin < token.txt
   ```

   The runner makes its own Ed25519 key; the private key never leaves it, and the server only ever sees the public
   key. Whoever holds the private key can sign evidence as this runner, so it must never be readable by the code a pull
   request runs: in CI, only the push job gets the secrets; on a self-hosted worker, the key belongs to a user that
   never runs pull-request code (or use `--print-env` secrets in a separate push job there too).

4. **Push evidence** from a job of its own. The job that runs vgate (and the pull request's tests) uploads its
   `reports/` as a CI artifact; a second job, which runs no code from the pull request and is the only one with the
   runner's secrets, downloads it and pushes:

   ```sh
   vgate push --stage uat            # the evidence vgate wrote to reports/, signed, uploaded; prints the run's link
   ```

   [push.md](push.md) has the GitHub Actions and GitLab CI setup and every option. A push from the same job that ran
   the pull request's code is not safe on untrusted pull requests.

## Single sign-on

Any OpenID Connect provider works: Google Workspace, Microsoft Entra ID, GitLab, Keycloak, Okta. Register an app with
the redirect URI `${VGATE_PUBLIC_URL}/api/v1/auth/oidc/callback`, then set in `.env`:

```sh
VGATE_OIDC_ISSUER=https://accounts.google.com
VGATE_OIDC_CLIENT_ID=...
VGATE_OIDC_CLIENT_SECRET=...
VGATE_OIDC_ALLOWED_DOMAINS=example.test     # only these email domains may sign in
VGATE_OIDC_LABEL=Masuk dengan Google
```

People still need an account: sign-on matches the provider's verified email to an existing user, so being in the
company directory is not enough to see evidence.

## Notifications

Project settings → Notifications: Slack (an incoming-webhook URL), email (needs `VGATE_SMTP_URL`) or a webhook to any
HTTPS endpoint, for failed runs, runs that need a person, passed runs and sign-offs, optionally only for one stage or
service, in Bahasa Indonesia or English. Webhooks carry `X-Vgate-Signature: sha256=<HMAC of the body>` with the
rule's secret, shown once when the rule is created. Targets that resolve to private, loopback or link-local addresses
are refused unless `VGATE_ALLOW_PRIVATE_WEBHOOKS=1`.

## Load, security scan and invariants

`vgate load`, `vgate dast` and `vgate invariants` write one report shape, so the server and the dashboard treat them
alike. Each is a run of its own kind (`load`, `dast`, `invariants`), filterable like any other.

The server never trusts the word a report wrote. It reads the report the way `vgate decide` does: an unknown verdict,
a missing `findings` list, a payload that is not an object or a `block` finding is `attention` at best and `failed`
when a finding blocks. A manifest that calls such a report `passed` is raised to what the report says, and the run
keeps the claim and the correction (`consistency`). A report that is not valid JSON is `attention`, never a pass.

The run page shows the verdict, the headline, the findings with their severity, and the kind's own measurements as
tables: load scenarios with their percentiles, error rate and rate against budget; DAST alerts with risk, confidence,
URL and whether an accepted alert covers them; invariants with their state, violations and sample rows. It also says
whether the report ran in a sealed environment. Only a sealed report counts toward a pull request's decision; a report
from a shared environment (the invariants of production, a scan of staging) is shown and never counted there.

A load, dast or invariants bundle must carry exactly one document with its kind's schema. With none (or only
unrelated ones), or with two, its outcome is `attention` at most, whatever it claims.

Nothing needs migrating: the kind is not constrained in the database.

## Changes and KPIs

Every run whose manifest names the same change (`change.id`: `pr-123`, `mr-45` or a branch's id, which `vgate push`
fills in) is one change. Its state is never stored: it is derived by the same rule as the GitHub status (below; one
piece of SQL serves both and the KPIs), over the change's decisions on its **head**: the newest commit its runner runs
reported (pull-request head commits when it has any, else the commits CI checked out), the one that first appeared
last. A late run for an older commit (a slow job, a re-run) never moves the head back, and decisions on other commits
do not decide the change. The same holds for a force-push back to a commit the change has already seen: it never
becomes the head again, so push a new commit (an empty one will do) to have it judged.

| State      | When                                                                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rejected` | a group's latest decision failed (an approval never overrides that; see `docs/agents.md` for an agent's verification), or was rejected, or a rejection holds |
| `open`     | otherwise, a group needs a person, a group that decided on an earlier commit has not decided on the head yet, or nothing has decided on the head             |
| `accepted` | every group passed, or was approved after it needed a person                                                                                                 |

A later pass in one service never hides a failure in another, and a service that has not run on the new commit yet
keeps the change open. _accepted at_ is when the change last became accepted, replaying its history (every decision
arrival and every sign-off on the head's decisions, in time order): the arrival of the decision that passed it, or the
sign-off that cleared it. A later redundant approval, or a later passing re-run of a group that had already cleared,
never moves it; a rejection that was taken back does.

A change's page shows its head and how each group stands on it (`head` on `GET /projects/{slug}/changes/{changeId}`,
read from the same rule): _clear_, _waiting_ for a person, _blocked_ (failed, rejected, or a rejection that holds) or
_missing_ (decided on an earlier commit, not yet on this one), each with a short reason. When only missing groups
block, the head is _acknowledgeable_: a project admin or QA lead can approve its latest decision with acknowledge
missing (see the GitHub check below).

A decision that needed a person is one that ended `attention`, or `neutral` (it judged nothing, for example
`not-applicable`): neither lets a change through without a sign-off.

A change is _reworked_ when, within one group of its gate or decision runs (same kind, service and stage), a run
failed or needed a person and a later run of that group is on a different commit: the code changed in response. A
re-run on the same commit (a flaky test), a failure in one service and a pass in another, or a single decision a
person approved is not rework. _Human review time_ is the time from each run that needed a person (a neutral decision
included) to its first
sign-off, summed per change (0 when nobody was needed). _Cost_ is the sum of the `cost.usd` its runs reported (a
runner's claim; a manual result can never carry one).

A change's title, branch, pull request and revert mark come from runner runs only: a manual upload can add evidence
to a change but never renames it, points it elsewhere or marks it a revert, and a change with only manual uploads is
listed but not counted in the KPIs. Runs of a runner that was revoked later still count: they were valid when they
were made. The change list is an activity feed, newest activity first: a change that becomes active again moves to
the top.

The KPI page (`GET /api/v1/projects/{slug}/kpis?days=30`) counts the changes whose first run falls in the window:

1. **Accepted changes** and the acceptance rate.
2. **Human review time** per accepted change: the median, and the share no person had to look at.
3. **Rework rate**: reworked accepted changes over accepted changes.
4. **Reverts and escaped defects**: changes marked as reverts (the revert rate is accepted reverts over accepted
   changes), and incidents detected in the window.
5. **Cost per accepted change**: over the accepted changes that reported a cost (not measured is never zero).

Every ratio is null when there is nothing to divide by, and a weekly series (Mondays, UTC) shows the trend.

## Incidents

An incident is a bug found after a change shipped (an escaped defect). Engineers, QA leads and admins record one
under the project's Incidents page or `POST /api/v1/projects/{slug}/incidents`: a title, severity, when it was
detected, optionally the change that introduced it (`pr-123`), the service and an http(s) link to the ticket or
postmortem. Resolving it, and naming the regression test that guards it now (`vgate incident add` writes one), is a
PATCH. Both are on the audit trail. Incidents linked to a change show on that change's page.

## Acceptance criteria

When a service declares acceptance criteria (`criteria/<STORY>.yaml`), the CLI gate writes a `vgate.criteria/1`
document bound by SHA-256 and summary to `verdict.json`, and `vgate push` uploads both in the signed `gate` bundle.
The server validates the binding and stores the criteria as written (never recomputing states from test results).
Manual criteria (`verifiedBy: manual`) are evidenced by manual runs naming their ids and approved by someone other
than the uploader.

- `GET /api/v1/projects/{slug}/criteria?branch=&service=` shows each service's criteria from its newest completed gate
  run on a branch (default `main`).
- `GET /api/v1/projects/{slug}/releases/{version}/criteria?stage=` shows a release's criteria per stage on its build
  digests, together with the manual evidence runs and their approval status.
- Stages on the ladder can set `requireCriteria: true` to refuse promotion until every accepted criterion of the
  release is proven at that stage.

Both endpoints are readable by project members and read tokens. See [criteria.md](criteria.md) for the full design.

## Sign-off as a GitHub check

With this, the approval in vgate is what lets a pull request merge.

1. Set `VGATE_SECRET_KEY` in `.env` (32 random bytes: `openssl rand -base64 32`): the token is stored encrypted with
   it (AES-256-GCM). Keep it with your other secrets; without it the token cannot be read back.
2. In GitHub, create a fine-grained personal access token (or a GitHub App installation token) for the one repository,
   with the permission **Commit statuses: Read and write** and nothing else.
3. Project settings → Integrations → GitHub (project admin): the repository (`owner/name`) and the token. The token
   is never shown again, logged or written to the audit trail.
4. In the repository's branch protection (or ruleset) for the default branch, add the required status check
   **`vgate/sign-off`**.

From then on every decision run whose pull request names its head commit (`pullRequest.headSha`, which `vgate push`
fills in; never the commit CI checked out, which on GitHub is a merge ref) sets `vgate/sign-off` on that commit. The
status is computed when it is sent, from every decision run for that commit, by the same rule as a change's state
(one piece of SQL serves both):

1. The runs are grouped by service and stage. Each group stands for its latest decision ("latest" is completion
   order: the run the server finished receiving last, not the time CI started it) and that run's latest sign-off:
   failed or rejected is `failure`; passed, or approved after it needed a person (`attention`, or `neutral`), is
   `success`; anything else is waiting for a person, `pending`.
2. A rejection holds. When a person rejected a decision, the group stays `failure` ("Rejected in vgate by _name_; sign
   off the new run") until a newer decision of the group is approved, or the rejected run itself is approved again. A
   newer decision that passes on its own does not lift it, and approving a failed run never does. The one exception
   is an agent's verification (`docs/agents.md`): a regression it proved holds its group on that commit, a later
   verification pass included, until a QA lead or admin overrules that run with a comment.
3. Every service and stage that decided on any commit of the same change or pull request is expected on this commit.
   One that has not decided here yet is `pending` ("Waiting for orders · pr on this commit"), so a service that passes
   first on a new commit never lets it through before the others report. When a service or stage was removed for
   good, a project admin or QA lead approves the commit's latest decision with **acknowledge missing** and a comment
   saying why (`acknowledgeMissing: true` on `POST /runs/{runId}/approvals`; audited): the commit no longer waits for
   the groups that are missing.
4. The groups combine: any `failure` fails the commit; otherwise any `pending` keeps it pending; otherwise it is
   `success`. With more than one group, the description names the blocking group (the most recent, with how many
   more), and the status links to that group's latest run.

The status is keyed on `pullRequest.headSha`: a decision without it (for example one whose CI did not say the pull
request's head) counts for its change but sets no status, and two pull requests with the same head commit share one
status.

A sign-off on any decision of the commit re-sends the status. A status is read, sent and recorded under a per-commit
lock, so neither a retried delivery nor a second server instance can land an older state after a newer one. It is sent
on the notification worker's own few database connections (`VGATE_DELIVERY_DB_CONNECTIONS`, 3 by default; that many
statuses are sent at a time), so a slow GitHub never holds the connections requests need. Deliveries
are retried with backoff for about a day (a new decision or sign-off for the commit starts the attempts again); a
repository GitHub reports as moved or renamed (301/307) is given up at once, with "repository moved or renamed" and the
new location on the integration page, which also shows the last delivery and GitHub's last error (for example "Bad
credentials" when the token expired). One repository can be connected to one project only (saving it in a second one
answers 409). Saving the integration (a new token, another repository, or adding it back after removing it) drops the
statuses still queued for an old repository and re-sends the current status of every commit with a decision in the
last 30 days, and of every commit whose status had been given up on. GitHub Enterprise Server: set
`VGATE_GITHUB_API_URL` (e.g. `https://github.example.test/api/v3`); it is an instance setting, never a per-project one.

Signers' names appear in the status descriptions ("Approved in vgate by _name_"), which everyone who can read the
repository can see: on a public repository, that is everyone.

Known limit: the changes list filtered by state reads every change run of the project to judge each change (about
0.3 s at 200,000 runs); the unfiltered list and the KPIs read only the changes they show or count.

Limits:

- **Merge queues (`merge_group`).** The status is set on the pull request's head commit only. A merge queue tests a
  commit of its own, and a run on it carries no pull request, so that commit never gets `vgate/sign-off`: a ruleset
  that requires the check for the merge queue too keeps the queue waiting.
- **Events without a pull request.** `vgate push` finds the pull request from a `refs/pull/N/merge` (or `/head`) ref and
  its head commit from the `pull_request` event. A workflow started by `workflow_run`, `pull_request_target`, `push` or
  `workflow_dispatch` has neither, so its decision runs set no status: run the decision in the `pull_request`
  workflow.

To rotate `VGATE_SECRET_KEY`: move the old value to `VGATE_SECRET_KEY_PREVIOUS`, set the new one, restart, save each
project's GitHub integration again (it is re-encrypted with the new key), then remove `VGATE_SECRET_KEY_PREVIOUS`.

## Storage in S3

Set `VGATE_STORAGE=s3` and the `VGATE_S3_*` variables in `.env` (any S3-compatible store; `VGATE_S3_FORCE_PATH_STYLE=1`
for most self-hosted ones). Files are content-addressed: the same screenshot pushed twice is stored once. The server
still needs a writable `/data` for uploads in progress.

## Backups and upgrades

Back up both:

```sh
docker compose exec -T postgres pg_dump -U vgate -Fc vgate > vgate-$(date +%F).dump
docker run --rm -v vgate_vgate-data:/data -v "$PWD":/backup alpine tar -czf /backup/vgate-data-$(date +%F).tgz -C /data .
```

To upgrade, pull the new version and `docker compose up -d --build`. Database migrations run at start, one at a
time, under a lock; there is nothing to run by hand. Read the release notes before skipping versions.

## The audit trail

Every sign-off, role change, runner enrolment and revocation, project change and run is an entry in an append-only,
hash-chained log: each entry's hash covers the one before it, and the database refuses edits and deletions of it.
Administration → Audit chain recomputes the whole chain and names the first entry that does not match. A project's
entries are under Project settings → Audit log.

To make the history checkable by someone who does not trust the server's administrators, anchor the head of the chain
from a CI they do not control (`vgate audit anchor`) and verify against it (`vgate audit verify`); the same page covers
checking one run's evidence (`vgate evidence verify`) and the per-change trust receipt. See [trust.md](trust.md).

## Security checklist

- TLS in front of the server; `VGATE_PUBLIC_URL` with `https` (it makes the session cookie `Secure` and turns on HSTS).
- `POSTGRES_PASSWORD` long and random; Postgres not published outside the compose network (it is not, by default).
- Runner secrets only in a push job that runs no pull-request code (never in the job that runs the tests); on a
  self-hosted worker, a key owned by a user that never runs pull-request code. Revoke a runner (Project settings →
  Runners) the moment its key may have leaked: every later bundle signed with it is refused.
- The server over https: `vgate` refuses plain http to anything but localhost unless told `--allow-insecure-http`.
- Single sign-on restricted to your domains; disable accounts of people who leave (their sessions end at once).
- Back up the database and the evidence volume; test a restore.

## Limits

- Files are served from the dashboard's own origin, as downloads unless they are images, video, plain text or JSON;
  a separate, cookieless origin for files is planned.
- `GET /audit/verify` proves the chain was not edited; it cannot prove the newest entries were not removed without an
  external anchor: anchor it with `vgate audit anchor` (see [trust.md](trust.md)).
- One file range per request for video.
