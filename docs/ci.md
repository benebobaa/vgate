# vgate in CI

Every pull request (GitHub) or merge request (GitLab) gets one vgate decision: `merge`, `needs-approval` or
`blocked`. What the decision means and how to tune it: [pr-verification.md](pr-verification.md). This page sets it up.

Everything runs the vgate version pinned in `vgate.yaml`, installed from the release (GitHub) or from the pinned image
(GitLab), never from the pull request's checkout, and no report the checkout carries is ever read as evidence. Every
change to the judge's own files (`vgate.yaml` with its pin, the CI files, `known-failures.yaml`) is a
`needs-approval` change. That decision cannot be the only lock: a pull request runs its own copy of the workflow and
installs the version its own `vgate.yaml` pins, so a changed judge could pass itself. CODEOWNERS with a required code
owner review (step 5) is what stops that.

## GitHub Actions

`vgate init --ci github` copies `ci/github/vgate.yml` to `.github/workflows/vgate.yml`, and
`ci/github/CODEOWNERS.example` to `.github/CODEOWNERS.vgate.example`.

| Job         | When                                                                 | Does                                                                                                                                            |
| ----------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan`      | always                                                               | the pinned version, the merge base, `vgate affected` (which services), `vgate risk` (how risky)                                                 |
| `gate`      | per affected service (every service on a push to the default branch) | `doctor --fix`, `up`, `gate`, `down`, then migrations, mutation and resources against the merge base; the verdict as evidence, the full reports |
| `guard`     | pull requests and merge queues, per affected or deleted service      | `vgate guard` against the merge base; its result as evidence                                                                                    |
| `decide`    | pull requests and merge queues, always                               | `vgate decide` over all evidence, `blocked` whenever a `gate` job failed or was cancelled; one sticky comment; the decision in the summary      |
| `approval`  | only on `needs-approval`, also when no service was gated             | waits in the protected environment `vgate-expectations` for a required reviewer                                                                 |
| `verdict`   | always                                                               | **the check to require**: passes on `merge`, or on `needs-approval` once approved                                                               |
| `automerge` | pull requests from the same repository                               | on `merge` after a passed (or skipped) `gate` with `VGATE_AUTOMERGE: 'true'`, turns on GitHub auto-merge; otherwise turns it off                |

Settings in the workflow's `env`:

| Variable             | Default   | Meaning                                                                       |
| -------------------- | --------- | ----------------------------------------------------------------------------- |
| `VGATE_PROJECT_DIR`  | `.`       | Where `vgate.yaml` sits, relative to the repository root                      |
| `VGATE_REPORTS_DIR`  | `reports` | The project's `reportsDir`                                                    |
| `VGATE_AUTOMERGE`    | `false`   | Auto-merge pull requests decided `merge` (start in shadow mode: leave it off) |
| `VGATE_MERGE_METHOD` | `squash`  | `merge`, `squash` or `rebase`                                                 |

Set it up once per repository:

1. **Environment.** Settings > Environments > New environment `vgate-expectations`. Add the required reviewers
   (people or a team, not the bot that opens pull requests) and tick "Prevent self-review". An approval covers one
   run, so every new push needs a new one. Without required reviewers (the environment was never created, or the
   plan offers none for private repositories) GitHub starts the job at once; the `approval` job then finds no recorded
   approval and fails, so `needs-approval` can never pass unreviewed.
2. **Branch protection** (or a ruleset) on the default branch: require pull requests and the status check
   `verdict`. Keep your other required checks (lint, unit tests) next to it.
3. **Auto-merge** (when you turn on `VGATE_AUTOMERGE`): Settings > General > "Allow auto-merge". GitHub then merges as
   soon as every required check passes. A merge made with the workflow's own token starts no further workflow runs;
   if a deploy or release workflow runs on pushes to the default branch, store a GitHub App or fine-grained token
   (contents and pull requests: write) as the secret `VGATE_MERGE_TOKEN`.
4. **Merge queue** (optional): require `verdict` in the queue too. The workflow runs on `merge_group` and judges the
   queued merge against the queue's base.
5. **CODEOWNERS.** Merge `.github/CODEOWNERS.vgate.example` into `.github/CODEOWNERS`, replace the placeholder team,
   and turn on "Require review from Code Owners". A pull request runs its own copy of the workflow (and can add new
   workflows that report a check named `verdict`), so every workflow, `vgate.yaml` and every `known-failures.yaml`
   need an owner's review before the checks they produce can be trusted. Without this, a pull request that edits the
   workflow can make `verdict` pass whatever vgate decides.

Permissions are per job and minimal: `contents: read` everywhere, `pull-requests: write` only for the comment,
`actions: read` only for the approval check, `contents: write` only for auto-merge. The workflow runs on `pull_request`, never `pull_request_target`; a pull
request from a fork gets a read-only token, so its comment and auto-merge steps skip with a notice while the gate,
guard, decision and `verdict` run as usual. Values a pull request controls (the pinned version, service names) reach
the scripts only through environment variables, and service names must be plain directory names.

Hosted Ubuntu runners have Docker, so services with compose stacks (PostgreSQL, Redis, Kafka, stubs) run as they do
on a laptop.

## GitLab CI/CD

Two CI/CD components (`spec:inputs`) to publish in your own components project; `ci/Dockerfile` builds the pinned
image they run.

- `ci/gitlab/regression-gate.yml`: include once per service. Adds `vgate:gate:<service>` (merge requests and the
  default branch) and `vgate:guard:<service>` (merge requests). On a merge request each job first runs
  `vgate affected` and exits at once when its service is untouched.
- `ci/gitlab/pr-decision.yml`: include once. Adds `vgate:decide` in the `.post` stage: it runs after every other job,
  failed ones too, reads their evidence, upserts one merge-request note with the decision, and passes on `merge`,
  passes on `needs-approval` only once an eligible approver approved after the latest push, and fails on `blocked`.

```yaml
include:
  - component: $CI_SERVER_FQDN/<your-components-project>/regression-gate@1
    inputs:
      service: orders
      image: registry.example/your-group/vgate:0.1.1
  - component: $CI_SERVER_FQDN/<your-components-project>/regression-gate@1
    inputs:
      service: payments
      image: registry.example/your-group/vgate:0.1.1
  - component: $CI_SERVER_FQDN/<your-components-project>/pr-decision@1
    inputs:
      image: registry.example/your-group/vgate:0.1.1
      approvers: group:your-group/verification-owners, some.username
      automerge: false
```

Why one include per service and not a matrix generated from `vgate affected`: GitLab cannot build `parallel:matrix`
from a job's output without a child pipeline, and a child pipeline generated at run time is one more file whose
content nobody reviewed. Static includes are reviewed like any other CI change, the jobs of untouched services finish
in seconds, and a service that has no include is not silently skipped: `vgate decide` finds it affected, finds no
evidence and blocks.

`regression-gate` inputs:

| Input         | Default                       | Meaning                                                                            |
| ------------- | ----------------------------- | ---------------------------------------------------------------------------------- |
| `service`     | required                      | The service's directory name                                                       |
| `image`       | required                      | The pinned vgate image (by version or digest; moving the pin is a reviewed change) |
| `environment` | `local`                       | The `service.yaml` environment                                                     |
| `reports_dir` | `reports`                     | vgate.yaml's `reportsDir`: deleted before each job, uploaded as the full reports   |
| `stage`       | `test`                        | The stage of both jobs                                                             |
| `services`    | a `docker:29.0.0-dind` daemon | CI services the stack needs; `[]` for a stack without Docker                       |
| `stack_host`  | `docker`                      | Exported as `STACK_HOST`: where the stack's published ports answer                 |

`pr-decision` inputs: `image` (the same pin), `approvers` (usernames and `group:<full/path>`, comma-separated),
`automerge` (default `false`: set merge requests decided `merge` to merge when the pipeline succeeds) and
`reports_dir` (as above).

The jobs run the image's vgate against the checkout (`--root`), so the service's directory comes from the project's
`servicesDir`. Evidence is only what vgate prints: every job deletes the reports directory before it runs and keeps
its scratch files outside the checkout, and `vgate:decide` takes the decision from `vgate decide --json`, never from a
file a merge request could have committed. Verdicts and guard reports name the commit they ran on; `vgate decide`
refuses evidence from another commit or a tree changed after it ran.

Set it up once per project:

- **Pipelines must succeed** (Settings > Merge requests) and a protected default branch.
- **A token.** `vgate:decide` posts the note, reads approvals and, with `automerge`, sets the merge, all through the
  API, which the job token cannot do. Create a project or group access token with scope `api` (role Developer when
  `automerge` is on, else Reporter) and store it as a masked, protected CI variable `VGATE_API_TOKEN`. Without it the
  decision still gates the pipeline; there is just no note, and `needs-approval` cannot pass.
- **CODEOWNERS** as the second lock: the judge's files and every `known-failures.yaml` need an approval from the
  verification owners, with "Require approval from code owners" on the protected default branch.

When the decision is `needs-approval`, `vgate:decide` lists the reasons and passes only when an approver from
`approvers` approved the merge request after its latest push:

- The author never counts.
- The time of the push is GitLab's (the merge request's latest diff version), not a commit date the author could
  write.
- An approval that is withdrawn does not count, and a push after the approval needs a new one.
- GitLab does not start pipelines on approval, so the approver re-runs the `vgate:decide` job.
- Any API error fails the job: the check fails closed.

What the runners need:

- **Docker for compose stacks.** A service whose stack has dependencies starts them with `docker compose` against a
  Docker-in-Docker daemon. The runner must allow privileged containers (Docker executor), or be a Kubernetes executor
  with a privileged `docker:dind` sidecar. A stack without Docker runs anywhere.
- **Ports.** With DinD, published ports answer on the `docker` host, not on `localhost`. A `service.yaml` writes its
  URLs as `http://${STACK_HOST:-localhost}:<port>` so the same file works on a laptop and in CI. On a Kubernetes
  executor, where the sidecar shares the pod's network, set `stack_host: localhost`.
- **Registry access** to pull the image.

Build and check the image locally: `pnpm task image:build`, then
`docker run --rm vgate:dev vgate doctor --service example --fix`.

## Steps that vgate.yaml turns on

Two measurements cost a rebuild or more per service, so the gate job (GitHub) and `vgate:gate:<service>` (GitLab) run
them only on a change (which has a merge base) and only when `vgate.yaml` asks:

| Step      | Runs when `vgate.yaml` sets  | Evidence         | What it costs                                                                                         |
| --------- | ---------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------- |
| mutation  | `policy.mutationScore: 0.7`  | `mutation.json`  | a rebuild and test run per planted bug ([mutation.md](mutation.md))                                   |
| resources | `policy.resources: required` | `resources.json` | two builds of the app and the API suite run (rounds + 1) times on each ([resources.md](resources.md)) |

```yaml
# vgate.yaml
policy:
  autoMerge: low
  resources: required
```

Both steps read the merge base's code from git, which is why both templates fetch the full history (GitHub
`fetch-depth: 0`, GitLab `GIT_DEPTH: '0'`); a shallow clone answers "Unknown base ref". A run that finds a problem
does not fail its job: its report travels as evidence and `vgate decide` weighs it. With `policy.resources: required`,
a service whose source changed and has no current `resources.json` (the step did not run, or its job timed out) is
`blocked`, so give the GitHub gate job's `timeout-minutes` room for the extra runs of a slow suite, or narrow the
workload with `budgets.workload.grep`.

## Dogfood: vgate's own evidence on a vgate server

vgate's own CI (`.github/workflows/ci.yml`, job `dogfood`) pushes the evidence of its gate the way a user's CI does,
to a throwaway server: no public server and no repository secret. After the four `gate` jobs it downloads their
`reports-<service>` artifacts, starts Postgres (a service container) and the server from `apps/server` with Bun, and:

1. `scripts/dogfood.ts bootstrap` creates the first admin, the project `vgate` and a one-time enrolment token;
2. `vgate runner enroll --print-env` (the token from `VGATE_ENROLL_TOKEN`) writes the runner's secrets to a file;
3. a step of its own, with only those secrets, runs `vgate push --reports <artifact> --project vgate --stage pr` per
   service;
4. `scripts/dogfood.ts verify` checks, signed in as the admin: one gate run per service with the outcome its
   `verdict.json` gives, every screenshot the gate wrote in the run as a screenshot, every file downloadable with the
   type the server must serve it as and the bytes pushed, `change.id = pr-<n>` on a pull request, and the audit
   chain intact. It writes a table (service, outcome, files, screenshots) to the job summary.

Both script commands can run again on the same server; every failure is listed with what was expected.

## What was tested, and what was not

- **GitHub workflow:** passes actionlint and parses; its jq and shell snippets were exercised on sample data. It has
  not yet run on a real pull request, merge queue, fork or the `vgate-expectations` environment.
- **GitLab components:** both parse and every job script passes `bash -n`. The approval check
  (`ci/gitlab/approval-check.sh`) was tested against a stubbed GitLab API:
  - passes when approved after the push;
  - fails when approved before the push, self-approved by the author, approved then withdrawn, approved by someone
    not eligible, never approved, or run without a token;
  - handles username lists and group members.

  Its message on a `needs-approval` decision (the reasons read from `reports/decision.json`) was checked locally.

- **Image:** builds (arm64), and `vgate version`, `doctor --fix`, `skills list` and the gate's selftest, typecheck
  and lint steps pass inside it. The amd64 build was not run.
- **Not tested, because they need a GitLab instance:** the components' input interpolation, job rules on real
  merge-request events, artifacts reaching the `.post` job, the note upsert and the merge API calls, DinD with TLS on
  real runners, the token's permissions, and the merge-request test widget.
