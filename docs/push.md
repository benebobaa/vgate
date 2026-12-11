# Pushing evidence to a vgate server

`vgate push` sends what vgate already proved (the verdict, guard, decision, resources, load, dast, invariants, mutation, migrations, smoke
and canary reports, with their screenshots, videos, Playwright traces, logs and JUnit) to a self-hosted vgate server,
where the team sees it, searches it and signs it off. The CLI stays the judge: push uploads evidence that is already
written and changes none of it. See [platform.md](platform.md) to run the server and
[architecture-platform.md](architecture-platform.md) for its design.

## The rule: the push key never meets pull-request code

A runner's key signs evidence as that runner. Anything that can read the key can sign anything. A pull request's
code runs during the gate (its tests, its stack script, its app, its migrations, its linters' plugins), so:

- **Push from a separate job.** The job that runs vgate uploads its reports as a CI artifact. A second job, which runs
  nothing from the pull request and is the only job given the runner's secrets, downloads them and pushes. This is
  the setup below, for GitHub and GitLab.
- **A push from the same job that ran the pull request's code is not safe on untrusted pull requests.** vgate strips
  its own secrets from every program it starts, but a process the pull request left running in that job (a later
  step's environment is readable by an earlier step's leftover process) or a tampered tool could still read them.
  Use a same-job push only where every pull request is trusted (a private repository whose contributors you trust).
- **On a self-hosted worker**, the key must belong to a user that never runs pull-request code: a separate account
  for the push job, or `--print-env` secrets handed only to a separate push job there too.

The signature says which runner sent which bytes. Like `vgate decide`, it cannot make evidence true that the pull
request's code tampered with before it was uploaded; start every gate job from an empty reports directory (the
templates do), and let the push job read only what that job uploaded.

## 1. Enrol a runner (once)

A project admin or QA lead issues a one-time enrolment token in the dashboard (Project settings → Runners). Pass it in
the environment or on standard input; `--token <token>` also works but shows in `ps` and shell history, and vgate
warns about it.

```sh
# For CI (the usual case): store nothing on this machine, print the four secrets once
VGATE_ENROLL_TOKEN=<token> vgate runner enroll --server https://vgate.example.com --name github-actions --print-env

# A dedicated machine that keeps its key in ~/.config/vgate/runners/<host>.json (0600, directory 0700)
vgate runner enroll --server https://vgate.example.com --token-stdin < token.txt
```

`--print-env` prints these lines. Store each as a secret of the push job only (GitHub: an environment or repository
secret; GitLab: a masked, protected CI/CD variable):

| Variable              | What                                                                       |
| --------------------- | -------------------------------------------------------------------------- |
| `VGATE_SERVER`        | The server's URL                                                           |
| `VGATE_PROJECT_SLUG`  | The project the runner belongs to (saves a round trip; optional)           |
| `VGATE_RUNNER_KEY_ID` | The key's id on the server                                                 |
| `VGATE_RUNNER_KEY`    | The private key (base64 of the PEM). Whoever holds it signs as this runner |

Only the public key leaves the machine. The name defaults to `github:<owner/repo>`, `gitlab:<group/project>` or the
host name. Enrolling again for the same server needs `--force`, checked before the token is spent. When the request
reached the server but no answer came back, vgate does not retry (the token may be spent): look for the runner in the
dashboard, revoke it if it is there, and enrol again with a new token.

The server must be `https`. Plain `http` is accepted only to `localhost` / `127.0.0.1` / `::1`, or with
`--allow-insecure-http` (on `runner enroll`, `runner status` and `push`).

Check a runner at any time. `vgate runner status` sends a signed request and prints the runner, its project and
whether it has been revoked (exit 1 when revoked or refused, 3 when the server cannot be reached):

```sh
vgate runner status [--server https://vgate.example.com]
```

Credentials are read from `VGATE_RUNNER_KEY` / `VGATE_RUNNER_KEY_ID` / `VGATE_SERVER` first (the key as PEM or base64
of the PEM), else from the file for `--server` (or `VGATE_SERVER`), else from the only enrolled file. With several
enrolled servers and none named, vgate stops and lists them.

## 2. CI: a gate job, then a push job

### GitHub Actions

```yaml
jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - name: Install vgate
        run: |
          curl -fsSL https://vgate.benelabs.tech/install.sh | VGATE_INSTALL_DIR="$HOME/.local/bin" sh
          echo "$HOME/.local/bin" >>"$GITHUB_PATH"
      - name: Gate
        run: |
          rm -rf reports              # evidence is only what this run writes
          vgate gate --service orders
      - uses: actions/upload-artifact@v7
        if: always() # a failed gate is evidence too
        with:
          name: vgate-reports-orders
          path: reports/
          if-no-files-found: ignore

  push:
    needs: gate
    if: always()
    runs-on: ubuntu-latest
    environment: vgate-push # holds the four secrets; give no other job access to it
    steps:
      # The pull request's files are checked out so push can tell committed files from evidence; nothing from them runs.
      - uses: actions/checkout@v7
      - name: Install vgate
        run: |
          curl -fsSL https://vgate.benelabs.tech/install.sh | VGATE_INSTALL_DIR="$HOME/.local/bin" sh
          echo "$HOME/.local/bin" >>"$GITHUB_PATH"
      - uses: actions/download-artifact@v8
        with:
          name: vgate-reports-orders
          path: reports/
      - name: Push
        env:
          VGATE_SERVER: ${{ secrets.VGATE_SERVER }}
          VGATE_PROJECT_SLUG: ${{ secrets.VGATE_PROJECT_SLUG }}
          VGATE_RUNNER_KEY_ID: ${{ secrets.VGATE_RUNNER_KEY_ID }}
          VGATE_RUNNER_KEY: ${{ secrets.VGATE_RUNNER_KEY }}
        run: vgate push
```

The reports directory is `reports/` unless vgate.yaml sets `reportsDir`; download into the same place. With a matrix
of services, upload one artifact per service and push each in a matrix push job: every gate writes the same file names.
Pull requests from forks get no secrets: the push job then exits 3 and sends nothing (never use `pull_request_target`
to work around that).

### GitLab CI

```yaml
vgate-gate:
  stage: test
  script:
    - rm -rf reports
    - vgate gate --service orders
  artifacts:
    when: always
    paths: [reports/]
    expire_in: 2 weeks

vgate-push:
  stage: .post
  when: always
  needs: [{ job: vgate-gate, artifacts: true }]
  script:
    - vgate push # runs nothing from the merge request; only this job sees the variables below
  # VGATE_SERVER, VGATE_RUNNER_KEY_ID, VGATE_RUNNER_KEY (and VGATE_PROJECT_SLUG): masked, protected CI/CD variables.
  # Protected variables reach protected branches only; for merge requests from forks they are never available.
```

## CI identities and OIDC: no stored key

An enrolled runner's key is a long-lived secret in your CI. With `--oidc` the job needs none: GitHub Actions and GitLab
CI issue every job an OIDC ID token, and vgate trades it for a short-lived runner credential (`docs/stages.md`, rule
6). Use it on `vgate push`, `vgate release create` and `vgate promote`.

1. A project admin registers a **CI identity** in Settings, CI identities: the issuer, the exact claims the job must
   carry (`repository`, and optionally `ref`, workflow and `environment`), the stages it may push to, whether it may
   create releases, and the stages it may promote to. The server's issuers are `VGATE_CI_OIDC_ISSUERS`; the audience a
   token must carry is `VGATE_CI_OIDC_AUDIENCE` (default: the server's public URL).
2. The job runs `vgate push --oidc github|gitlab --server <url> --project <slug>` (or `VGATE_SERVER` and
   `VGATE_PROJECT_SLUG`). vgate makes an Ed25519 key in memory, gets the job's ID token, sends the server the token and
   the public key (`POST /api/v1/ci/token-exchange`), and signs the request with the key from then on, exactly as an
   enrolled runner does. The credential lasts at most one hour.

| Flag or variable   | Meaning                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `--oidc github`    | The token comes from `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, which GitHub sets for the job   |
| `--oidc gitlab`    | The token is the variable `VGATE_ID_TOKEN`, which the pipeline declares under `id_tokens:`                                |
| `--audience`       | GitHub only: the audience to ask for. Default `VGATE_OIDC_AUDIENCE`, else the server URL (as normalized, no trailing `/`) |
| `VGATE_READ_TOKEN` | For `promote --check` only: a project read token (`vgr_...`, Settings, Read tokens). Nothing is signed, no key is needed  |

On GitLab the audience is whatever the pipeline puts under `aud:`; it must equal the server's expected audience.
`--audience` with `--oidc gitlab` is refused.

### GitHub Actions

The job needs `permissions: id-token: write`; without it GitHub sets no token and vgate exits 3 and says so. Give it to
the push job only, and keep the same separation as above: that job runs nothing from the pull request.

```yaml
push:
  needs: gate
  if: always()
  runs-on: ubuntu-latest
  permissions:
    id-token: write # lets this job ask GitHub for its OIDC ID token
    contents: read
  steps:
    - uses: actions/checkout@v7
    # ... install vgate, download the reports artifact, as in section 2 ...
    - name: Push
      env:
        VGATE_SERVER: https://vgate.example.com
        VGATE_PROJECT_SLUG: shop
      run: vgate push --oidc github --stage sit
```

A release and its promotions, from a deploy job:

```yaml
release:
  runs-on: ubuntu-latest
  permissions: { id-token: write, contents: read }
  env:
    VGATE_SERVER: https://vgate.example.com
    VGATE_PROJECT_SLUG: shop
  steps:
    - uses: actions/checkout@v7
    - run: vgate release create --oidc github --version "$VERSION" --build orders="$ORDERS_DIGEST" --build payments="$PAYMENTS_DIGEST"
    - run: vgate promote --oidc github --release "$VERSION" --to uat # exit 1 with the reasons when not eligible
```

A CD job that only needs to look uses a read token, no key and no `id-token` permission:

```yaml
- name: Deploy only when vgate says so
  env:
    VGATE_SERVER: https://vgate.example.com
    VGATE_PROJECT_SLUG: shop
    VGATE_READ_TOKEN: ${{ secrets.VGATE_READ_TOKEN }}
  run: vgate promote --check --release "$VERSION" --to production && ./deploy.sh production
```

### GitLab CI

Declare the token under `id_tokens:` with the audience the server expects. The variable must be called
`VGATE_ID_TOKEN`:

```yaml
vgate-push:
  stage: .post
  when: always
  needs: [{ job: vgate-gate, artifacts: true }]
  id_tokens:
    VGATE_ID_TOKEN:
      aud: https://vgate.example.com
  variables:
    VGATE_SERVER: https://vgate.example.com
    VGATE_PROJECT_SLUG: shop
  script:
    - vgate push --oidc gitlab --stage sit
```

`vgate release create --oidc gitlab ...` and `vgate promote --oidc gitlab ...` work the same way. A self-hosted GitLab
must be listed in the server's `VGATE_CI_OIDC_ISSUERS`.

### What it never does

- The key and the ID token live in memory. They are never written to a file, a report, a log or an error message:
  anything a server or a network error says is scrubbed of them before it is printed, and `--json` carries none of
  them.
- `VGATE_READ_TOKEN`, `VGATE_ID_TOKEN` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` are stripped, like every judge secret, from
  every program vgate starts (the gate's steps, agents, runners' containers), so a pull request's code cannot turn
  them into a credential.
- Pushes with the credential reach only the stages the identity lists (`vgate push` says so before it sends anything);
  release creation needs `canCreateReleases`, and a promotion needs the stage in `canPromote`.
- The exchange is not retried when the token may already have been used (the server accepts each token once): only a
  connection that never carried the request, or a busy answer (429, 502, 503, 504), is retried. GitHub's token request
  is retried like any read.

### Exit codes of `release create`, `promote` and `--oidc`

| Code | Meaning                                                                                                                                       |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Done: the release exists, the promotion is recorded, or (`--check`) the stage is promoted or eligible                                         |
| `1`  | The server said no: a conflict, a project with no ladder, an identity or token it does not accept, a release not eligible (the reasons print) |
| `2`  | A wrong flag: a bad version, digest, commit, stage, `--oidc` value, or a missing `--server` or `--project`                                    |
| `3`  | Not ready: no key or OIDC token, no read token for `--check`, or the server unreachable or failing after the retries                          |

## 3. What `vgate push` sends

```sh
vgate push --dry-run       # every manifest, file, size, outcome and commit; contacts no server, needs no credentials
vgate push                 # send it
vgate push --stage uat --kind gate --service orders --build-digest sha256:...
vgate push --reports ./downloaded/reports-orders   # a CI artifact downloaded anywhere; needs no vgate project
```

| Flag                    | Default                                              | Meaning                                                                                          |
| ----------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `--server`              | `$VGATE_SERVER`, else the enrolled server            | Which server                                                                                     |
| `--project`             | `$VGATE_PROJECT_SLUG`, else the runner's own project | The project's slug; the server refuses another project's                                         |
| `--stage`               | `$VGATE_STAGE`, else `pr`                            | Where in the ladder this ran: `pr`, `sit`, `uat`, `production`                                   |
| `--kind`                | all                                                  | Only one kind: `gate`, `journey`, `guard`, `decision`, `resources`, ...                          |
| `--service`             | all                                                  | Only one service's evidence (mutually exclusive with `--journey`)                                |
| `--journey`             | all                                                  | Only one cross-service journey's evidence (`kind: journey`; mutually exclusive with `--service`) |
| `--build-digest`        | none                                                 | The build under test (an image digest)                                                           |
| `--reports`             | the project's `reportsDir`                           | Push from this directory (a real directory, not a symlink)                                       |
| `--change`              | from the pull/merge request, else the branch         | The change the evidence belongs to: `pr-<n>`, `mr-<n>`, `branch-<slug>-<hash>`                   |
| `--cost-usd`            | `$VGATE_AGENT_COST_USD`                              | What the agent's work cost, in US dollars                                                        |
| `--cost-input-tokens`   | `$VGATE_AGENT_INPUT_TOKENS`                          | The agent's input tokens                                                                         |
| `--cost-output-tokens`  | `$VGATE_AGENT_OUTPUT_TOKENS`                         | The agent's output tokens                                                                        |
| `--cost-agent`          | `$VGATE_AGENT_NAME`                                  | Which agent (`claude-code`, `codex`, ...); needs an amount too                                   |
| `--job`                 | none                                                 | The agent job (a UUID) the evidence answers (`docs/agents.md`); sets `job.id`                    |
| `--oidc`                | none                                                 | `github` or `gitlab`: sign with a credential from the job's OIDC token (above)                   |
| `--audience`            | `$VGATE_OIDC_AUDIENCE`, else the server URL          | With `--oidc github`: the audience of the ID token                                               |
| `--dry-run`             |                                                      | Print the manifests; contact no server                                                           |
| `--allow-insecure-http` |                                                      | Allow a plain-http server that is not on this machine                                            |

### The change, reverts and cost

Every bundle names the change it belongs to, so the server can count per change (accepted changes, rework, reverts,
cost per accepted change): `pr-<n>` on a GitHub pull request (`GITHUB_REF` `refs/pull/<n>/...`), `mr-<n>` on a GitLab
merge request (`CI_MERGE_REQUEST_IID`), else `branch-<slug>-<8 hex of the branch name>`. `--change` sets it
explicitly. Without a pull request, merge request or branch (a detached HEAD outside CI) no change is recorded.

A push to the default branch records no change either: it is not a change under review, and counting it would count
every merged change twice. That is GitHub's `push` event on `refs/heads/<the repository's default branch>` (read from
`GITHUB_EVENT_PATH`) and GitLab's `CI_COMMIT_BRANCH` equal to `CI_DEFAULT_BRANCH`. `--change` still sets one.

The pull or merge request's head commit, at full length, goes in `pullRequest.headSha`: on GitHub from the event file
(`pull_request.head.sha`); on GitLab `CI_MERGE_REQUEST_SOURCE_BRANCH_SHA` (merged-results and merge-train pipelines),
else `CI_COMMIT_SHA` only in a detached merge-request pipeline, where it is the source branch's head; otherwise none
is claimed. Every commit id in the manifest is full length: a short one (a decision's `head`) is resolved in the
checkout, and recorded as `null` when it cannot be.

`change.revert` is set when the change's commit message is a revert (`Revert "..."` or `This reverts commit <sha>`):
the message of the request's head commit, else (a shallow checkout lacks it) the request's title and body (what
GitHub's Revert button writes), else the judged commit's, else HEAD's. A merge commit the CI made up (GitHub's
`refs/pull/<n>/merge`, GitLab's merged results) is never read: its message says nothing about the change.
`--dry-run` prints which message decided it.

The cost is a claim the runner makes, recorded only when given (never 0 by default). The agent harness reports it:
`claude -p --output-format json` prints `total_cost_usd` and the token counts in `usage`; pass them on as
`--cost-usd` / `--cost-input-tokens` / `--cost-output-tokens` (or the `VGATE_AGENT_*` variables) with `--cost-agent`.
It goes on one bundle of the push (the decision's when there is one, else the gate's), so a change's cost is counted
once per push: give it on one push per change.

### Exactly what vgate wrote

Push reads only the files vgate's commands write, at the places they write them, in the project's reports directory
(`reportsDir` in vgate.yaml, `reports` by default). Each document becomes one bundle with its artifacts:

| Document (top of the reports directory)    | Kind           | Artifacts                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verdict.json` (`vgate gate`)              | `gate`         | `junit/*.xml`; the `test-results/**` written since the gate started (screenshots, videos, `trace.zip`, other); `gate/*.log`; `ui/**`; `logs/findings.jsonl` (report: the masked log-check findings, docs/logs.md; never the raw capture); `coverage/**` (report, except `coverage/criteria.json`, which attaches as a second document `vgate.criteria/1` only when bound by `verdict.json`) |
| `verdict.json` (`vgate gate --journey`)    | `journey`      | Same artifacts as `gate`, plus `manifest.journey` derived from `verdict.json`'s `journey` block (`service` is the journey's name, title `journey <name>/<env>`). Refused before sending if `validateJourneyBlock` fails or the manifest and verdict disagree (`journeyMismatch`); partial runs push with outcome `attention`                                                                |
| `smoke.json` (`vgate smoke`)               | `smoke`        | `smoke/**`; the `junit/*.xml` and `test-results/**` written since the smoke run started (the gate shares those directories)                                                                                                                                                                                                                                                                 |
| `guard.json` (`vgate guard`)               | `guard`        | none (a repository-wide guard, `_repo`, is pushed without a service)                                                                                                                                                                                                                                                                                                                        |
| `decision.json` (`vgate decide`)           | `decision`     | `decision.md`                                                                                                                                                                                                                                                                                                                                                                               |
| `resources.json` (`vgate resources`)       | `resources`    | `resources.md`                                                                                                                                                                                                                                                                                                                                                                              |
| `load.json` (`vgate load`)                 | `load`         | `load.md`                                                                                                                                                                                                                                                                                                                                                                                   |
| `dast.json` (`vgate dast`)                 | `dast`         | `dast.md`                                                                                                                                                                                                                                                                                                                                                                                   |
| `invariants.json` (`vgate invariants`)     | `invariants`   | `invariants.md`                                                                                                                                                                                                                                                                                                                                                                             |
| `mutation.json` (`vgate mutate`)           | `mutation`     | none                                                                                                                                                                                                                                                                                                                                                                                        |
| `migrations.json` (`vgate migrations`)     | `migrations`   | none                                                                                                                                                                                                                                                                                                                                                                                        |
| `canary.json` (`vgate canary`)             | `canary`       | none                                                                                                                                                                                                                                                                                                                                                                                        |
| `verification.json` (`vgate runner serve`) | `verification` | `agent/**` (the agent's tests as `report`, `agent/transcript.log` and the re-check's logs as `log`, its JUnit as `junit`); the `junit/*.xml`, `test-results/**` and `gate/*.log` written since it started                                                                                                                                                                                   |
| `reproduction.json` (`vgate runner serve`) | `reproduction` | as `verification.json`                                                                                                                                                                                                                                                                                                                                                                      |

`load.json`, `dast.json` and `invariants.json` share one report shape (`packages/schema/checks.ts`, `CheckReport`). Push
records the verdict a report stands for, not only the word it wrote: an unknown verdict, a report without its
`findings` list, or one with a `block` finding is never `passed` (`checkVerdict`, fail-closed). The bundle's outcome is
`passed` for `pass`, `failed` for `breach`, `attention` for `needs-review` and `inconclusive`, `neutral` for
`not-applicable`; its summary reads `LOAD BREACH orders: checkout p95 412 ms > 300 ms`. The server judges the same way
and raises a manifest that claims better. Reports from a shared environment (`sealed: false`, such as the invariants of
production) are pushed like any other; only `vgate decide` leaves them out of a pull request's decision.

A file of that name anywhere else (`reports/api/verdict.json`) is not read. A file git tracks is never pushed and is
listed as skipped: evidence is what this run wrote, not what the pull request committed. A document is also checked
by its `schema`. A signed document (`{payload, signature}`, written when `VGATE_SIGNING_*` is set) is read through its
payload and uploaded byte for byte, signature included.

Playwright's output under `test-results/` is labelled with the test that wrote it: the title JUnit names it under
(Playwright lists each test's attachments there), else the words of its folder. Titles are printable and at most 500
characters; a JUnit report that cannot be read or is not one is skipped with a warning, and the evidence still goes.
`vgate gate` clears `test-results/` before a run that runs the tests, so an earlier run's screenshots never sit beside
this verdict.

The manifest records the document's own verdict word and the outcome it maps to (`passed`, `failed`, `attention`,
`neutral`; a partial gate run that passed is `attention`), its one-line summary, the commit the document says it
judged, the commit CI checked out (`ci.sha`, from `GITHUB_SHA` / `CI_COMMIT_SHA`: the dashboard can show when the two
differ, and `--dry-run` prints it), the branch, the pull or merge request, the CI run's URL and job, its times and the
vgate version.

#### Acceptance criteria binding

When `verdict.json` records `criteria: { sha256, summary }` (written by a gate run for a service with a `criteria/`
directory, see [criteria.md](criteria.md)), `vgate push` attaches `reports/coverage/criteria.json` as a second document
of the gate bundle (schema `vgate.criteria/1`, path `coverage/criteria.json`) only after checking that its SHA-256
matches `verdict.json`, its document validates (`validateCriteriaDocument`), its summary matches `verdict.json`, and
its `service` and `commit` match the manifest. If `coverage/criteria.json` is missing, stale, forged, or mismatched,
the push fails with exit code 1 and sends nothing. When `verdict.json` carries no `criteria` binding, any
`coverage/criteria.json` lying in the reports directory is ignored and never attached.

### Upload

1. The signed manifest is sent. The request itself is signed too (`X-Vgate-Runner`, `X-Vgate-Date`,
   `X-Vgate-Content-SHA256`, `X-Vgate-Runner-Signature` over `POST /api/v1/bundles <date> <body sha256>`), so the
   server checks the key before it reads the body. The server answers with the files it does not have yet.
2. Only those are uploaded, four at a time, each from a file opened once and checked against its hash while it is
   sent: a file that changed after it was hashed is not sent, and that bundle fails.
3. The bundle is completed and becomes a run; push prints its URL, `<server>/projects/<slug>/runs/<id>`.

A bundle's id is derived from the project, the stage, the kind and the document's SHA-256: pushing the same evidence
again (a retried job) finds the same bundle and keeps one run. The same document with other details (pushed from
another job, with another vgate version) is refused as a conflict: the first push stands.

Network errors, 5xx and 429 answers are retried with exponential back-off; a 4xx answer is the server's decision and
is never retried.

### Safety

- Files are read only from inside the reports directory. A symlink (to a file or a directory) is never followed; it
  is listed as skipped. A file that vanishes while push reads it is skipped.
- A file whose path the server would refuse (control or bidirectional characters, a backslash, too long) is left out
  with a warning; so is an artifact over the per-file limit (512 MiB). A document over 16 MiB is skipped. A bundle
  over 2000 files or 4 GiB is refused before anything is sent.
- File names and the server's messages are printed with control characters escaped.
- The media type is recorded from the extension, never sniffed; the server shows only images, video, plain text and
  JSON inline and serves everything else (HTML reports included) as a download.

### Exit codes

| Code | Meaning                                                                                                          |
| ---- | ---------------------------------------------------------------------------------------------------------------- |
| `0`  | Every bundle was pushed (or was already there), or there was nothing to push                                     |
| `1`  | A bundle was refused, by the server or before sending (a conflict, a file that changed): the bundle, its id, why |
| `2`  | Wrong flags, plain http without `--allow-insecure-http`, several enrolled servers and none named                 |
| `3`  | Not ready: no credentials, or the server unreachable or failing after the retries                                |

Every bundle that can be pushed is pushed; the exit code is the worst of them. An unreachable server stops the run.

Branch and pull request come from `GITHUB_HEAD_REF` / `GITHUB_REF_NAME` / `GITHUB_REF` (`refs/pull/<n>/merge`) on
GitHub and `CI_COMMIT_REF_NAME` / `CI_MERGE_REQUEST_IID` on GitLab; elsewhere the branch is `git rev-parse
--abbrev-ref HEAD`.
