# Agent runners

vgate's verdicts come from deterministic tools. Agents (Claude Code, Codex, any harness) make that judge far more
powerful: they write the tests nobody wrote, try the paths nobody tried, reproduce the bug a customer reported. This
page is how vgate lets the team's own agents do that work unattended, without ever being able to fool the judge.
How a person checks the result without trusting the agent or the server is in [trust.md](trust.md).

```
dashboard / webhook ──► server: job queue, budgets, stop switch, hourly audit
                              ▲ claim · heartbeat · finish (signed by the runner's key)
vgate runner serve ───────────┘
  ├─ sandbox: a checkout of the commit to work on (worktree, or a container)
  ├─ the agent (your harness, your model key) works inside it: it can run vgate, write tests; it holds no key
  └─ the runner re-runs what the agent produced, deterministically, and pushes signed evidence
```

## Rules

1. **The agent never holds a key.** The runner's key and every judge secret are stripped from the agent's environment
   (`withoutJudgeSecrets`). The runner, a trusted process, runs the deterministic checks itself and signs what they
   found. Whatever the agent writes, a verdict file included, is untrusted data.
2. **An agent's FAIL counts only when it is evidence-backed.** The agent proves a problem by writing a test. The runner
   runs that test itself on the commit under review and on its base: failing on the head and passing on the base is a
   regression the change introduced (`failed`); failing on both is a defect that already existed (a note). An agent
   saying "looks wrong" without such a test is a note for a person (`attention`), never a block.
3. **An agent's PASS adds nothing.** It never turns a red check green and never replaces a deterministic gate.
4. **Budgets are enforced twice.** Per job (dollars and minutes): the runner stops the agent at either. Per project
   per day: the server stops handing out work when the day's spend reaches the cap. Spend is what the harness reports
   (for Claude Code, `--output-format json` gives `total_cost_usd`).
5. **A stop switch.** A project admin can stop all agent work: no job is handed out, and running jobs are told to stop
   at their next heartbeat. Lifting it is audited like setting it.
6. **Text from outside is data.** A bug report, a pull request description or feedback is passed to the agent wrapped
   as untrusted data, capped in length, and flagged when it looks like an attempt to give the agent instructions.
7. **The audit trusts side effects, not prose.** Every hour the server checks: jobs whose lease expired are retried or
   failed, runners that went silent are marked, and a job reported finished must point at evidence bundles that
   exist and came from that runner.
8. **Separation of powers.** A verification job records the runner's agent family; it is never handed to a runner
   whose family matches the change's author when the author is known (a `vgate.claim/1` author claim).

### What evidence-backed means, and its limit

Running untrusted code (an adversarial agent or a pull request's own app and tests) inside its container means that
code can still forge results from inside the container. The runner removes every cheap forgery vector and every
host-side leak — strict container exit-code checks, Playwright-only JUnit collection, safe XML parsing, identical
head/base test runs, git-blob config reads, per-job object isolation, and isolated Docker environments — while the
server's rules carry the hard guarantees: an agent's `PASS` clears nothing (rule 3), and an agent's `FAIL` can be
overruled only by a project `qa_lead` or `admin`, with a comment, in the audit log.

## Jobs

| Kind            | Input                               | What the runner proves                                                               | Evidence               |
| --------------- | ----------------------------------- | ------------------------------------------------------------------------------------ | ---------------------- |
| `verify-pr`     | a pull request and its head commit  | the deterministic gate on the head; every test the agent added, run on head and base | `vgate.verification/1` |
| `reproduce-bug` | a bug report (an incident, or text) | the agent's reproduction test, run on the target commit: failing means reproduced    | `vgate.reproduction/1` |

A verification run takes part in the change's decision like a decision run (`docs/platform.md`): a regression it
proved blocks the change and the `vgate/sign-off` status, and **holds** the verification group blocked on that commit.
A later verification `PASS` on the same head never clears it (rule 3). The hold is lifted only by a new head commit, or
by a project `qa_lead` or `admin` approving that failed verification run with a comment (`POST /runs/{runId}/approvals`;
other roles get 403, no comment 400; audited as `approval.recorded` with `overrulesAgent: true`). Each failed
verification run on the head must be overruled on its own. A failed deterministic `decision` run can never be lifted
by an approval. Notes (`attention`) wait for a person.

### The server's side

- **Policy.** Per project (`PUT /projects/{slug}/agent-policy`, project admin): `enabled`, `dailyUsdCap`, per-kind
  default budgets, `autoVerifyPullRequests`, `autoReproduceIncidents`. A project with no policy has agents off and a cap
  of 0. A job's budget is the policy default; a request may only lower it (400 otherwise). Queueing needs the policy
  enabled (409); a stopped project still queues, and hands nothing out until resumed. A verify-pr job whose `baseSha`
  equals its `headSha` is refused (400).
- **Claim** (`POST /runners/jobs/claim`) locks the project's policy row and hands out the oldest queued job of an
  accepted kind that fits the day's budget, atomically (`FOR UPDATE SKIP LOCKED`: two runners never get the same job),
  with a lease of `VGATE_AGENT_LEASE_SECONDS` (120 s by default, 30 to 3600). It answers 204 when the project is
  stopped, the policy disabled, or no job fits: today's spend (since 00:00 UTC) plus what every running job may still
  spend (`budget − spent`) plus this job's budget must stay within `dailyUsdCap`, so parallel claims cannot race past
  the cap. The claim's `agent.family` must agree with what its harness and model imply (400 otherwise; a custom harness
  with an unrecognised model keeps its declared family). A verify-pr job is skipped for a runner whose family matches
  an author family the server knows for the head, and for a runner of an opaque family (`multi`, `cursor`, `unknown`)
  once any author family is known. The author family comes from a runner's `vgate.decision/1` for that head (its
  `author.family`, written by `vgate decide` from a verified `vgate.claim/1`) or a `vgate.claim/1` document's
  `detected.family`, recorded on the run (`runs.author_family`) before a document over 256 KiB is truncated. With no
  author known the claim goes ahead and the audit entry records `authorFamily: unknown`.
- **Heartbeat** first records the spend: the figure is the job's cumulative spend, never lowered and not clamped to
  its budget (up to a hard ceiling of $1,000 per job), so an overrun counts against the daily cap and shows in the
  KPIs. That holds even when the job was cancelled meanwhile. A job that may not go on (cancelled or finished, its
  lease expired, the project stopped or agents disabled) gets `continue: false` with a reason and `leaseSeconds: 0`,
  and its lease is not extended. Otherwise the lease is extended, and the answer is `continue: false` once the job's
  dollars or minutes are spent or the day's cap is reached. Another runner's job (or one back in the queue) is 409.
- **Finish** is accepted only from the claiming runner while the job is `running`, its lease has not expired, and
  the project's agents are enabled and not stopped (409 otherwise). Every `bundleIds` entry must be a completed
  bundle of the project, pushed by this runner, whose manifest `job.id` is this job (422 otherwise); `succeeded` needs
  at least one. The recorded outcome is the worse of the runner's word and those runs' outcomes; `evidenceBacked` and
  `reproduced` are recorded true only when a run shows it.
- **Bundles.** A manifest with `job.id` is accepted (`POST /bundles`, 422 otherwise) and completed
  (`POST /bundles/{id}/complete`, with the job row locked; 409 otherwise, and no run is created) only while that job of
  the runner's project is `running` under this runner's claim, its lease has not expired, and the project's agents are
  enabled and not stopped. A `verification` bundle must answer a verify-pr job, name its pull request and head
  (`pullRequest.number`, `pullRequest.headSha`) and carry exactly one `vgate.verification/1` document; a
  `reproduction` bundle answers a reproduce-bug job with exactly one `vgate.reproduction/1`. A manual upload never
  answers a job. The run records the job (`runs.job_id`).
- **Automatic jobs** (`createdBy: system`): with `autoVerifyPullRequests`, a runner's decision run on a pull request's
  head queues one verify-pr job for that head unless one that counts exists: a cancelled job does not count, nor
  does one an agent of the head's author family (or an opaque family) took before the author was known; with `autoReproduceIncidents`, a new
  incident queues a reproduce-bug job whose report is the incident's title and description (untrusted).
- **The audit** runs at startup and every `VGATE_AGENT_AUDIT_INTERVAL_MS` (1 h): a running job whose lease expired goes
  back to the queue, or fails (`lease expired`) on its third attempt; each runner that held one is recorded
  (`runner.silent`); a finished job whose runs no longer resolve to it and its runner is flagged once
  (`job.evidence_missing`). Creating, cancelling, claiming, finishing, expiring, the policy and the stop switch are all
  in the audit log.
- **Cost.** A change's cost (and the KPIs') counts the recorded spend of each job its runs answer, once per job, in
  place of what those runs' manifests claimed; other runs count their `cost.usd`. A job with no runs in a change (or
  none at all) counts toward the daily cap only.

### Evidence documents

The runner writes these after re-running the agent's tests itself; the server reads only the fields below (a document
over 256 KiB keeps just what decides the outcome). `job` is `{ id }`, as in the manifest; a document naming another
job, or `job` in any other shape, is `attention`.

```text
vgate.verification/1  { schema, job, verdict: PASS | PASS+NOTES | FAIL, evidenceBacked: boolean, headSha, baseSha,
                        tests: [{ file, title, head: pass|fail|error, base: pass|fail|error|null }], notes: [string],
                        agent: { harness, model, family }, costUsd? }
vgate.reproduction/1  { schema, job, reproduced: boolean, commitSha, test: { file, title } | null,
                        result: fail | pass | error, notes: [string], agent, costUsd? }
```

| Document                          | Run outcome                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------ |
| verification `PASS`               | `passed` (clear: it adds nothing)                                              |
| verification `PASS+NOTES`         | `attention` (a person reads the notes)                                         |
| verification `FAIL`, backed       | `failed`: `evidenceBacked` and a test with `head: fail`, `base: pass` (rule 2) |
| verification `FAIL`, not backed   | `attention`, never a block                                                     |
| reproduction, `reproduced: true`  | `attention` (a person looks; not a verdict on a change)                        |
| reproduction, `reproduced: false` | `neutral`                                                                      |

For these kinds the run's outcome comes only from the required document (`vgate.verification/1` or
`vgate.reproduction/1`), never from `manifest.outcome`, so an unbacked `FAIL` or a reproduction is never `failed`. A
document whose own `schema` differs from the one the manifest declares, or that names another job than the manifest,
makes the run at least `attention` (a backed `FAIL` stays `failed`). In the shared decision rule
(`apps/server/src/decisions.ts`) verification runs are groups of their own (kind `verification`, service, stage): a
failed one blocks and holds the group on that head (see above), attention waits for a sign-off, passed is clear. They are never expected on a new head, and a head
with only verification runs waits for a decision. Reproduction runs never touch a change's state or its status.

Later (M2b-2): feedback triage into reproduction jobs, post-release fuzzing compared with the previous release, and
opening a pull request with the reproduction test (needs a token that may write to the repository: the team's call).

## Running one

```sh
vgate runner enroll --server https://vgate.example.test --token-stdin < token.txt   # once
docker build -f deploy/runner.Dockerfile -t vgate-runner:1 .                         # the sandbox image, once
vgate runner serve --harness claude --model <model> --image vgate-runner:1          # claims work until stopped
vgate runner serve --harness claude --image vgate-runner:1 --once --json            # at most one job (CI, cron)
```

| Flag                    | Default                             | Meaning                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--harness <id>`        | required                            | `claude`, `codex`, `cursor`, ... or a name from `--harness-file`                                                                                                                                                                                                                                                                                                              |
| `--model <m>`           | the harness's own                   | The model; with the harness it gives the agent family the claim reports (rule 8)                                                                                                                                                                                                                                                                                              |
| `--image <image>`       | required                            | The sandbox: the agent and every re-check run in containers of it (`deploy/runner.Dockerfile`)                                                                                                                                                                                                                                                                                |
| `--kinds <list>`        | `verify-pr,reproduce-bug`           | The job kinds this runner takes                                                                                                                                                                                                                                                                                                                                               |
| `--max-parallel <n>`    | `1`                                 | Jobs at once (1 to 16)                                                                                                                                                                                                                                                                                                                                                        |
| `--network <mode>`      | `bridge` (agent); `none` (re-check) | The agent container's network (needs its model's API; use an egress-restricted network in production). Re-check containers default to `none`, using `--network` only when `--docker-host` is given so they can reach that daemon                                                                                                                                              |
| `--docker-host <url>`   | none                                | A dedicated, disposable Docker daemon (`tcp://` or `ssh://`) the re-check containers get as `DOCKER_HOST` via a `0600` temp `--env-file` (never overriding the host client's `DOCKER_HOST`), for services with declared Docker environments; never this machine's own (refused after endpoint normalization). Enables `--network` on re-check containers so they can reach it |
| `--pass-env <A,B>`      | none                                | More variables the agent's container gets; judge secrets, coordinator tokens, and `DOCKER_*` variables are refused                                                                                                                                                                                                                                                            |
| `--unsafe-worktree`     |                                     | No containers: the agent and the code under test run as this user (see below). `--sandbox worktree` alone is refused                                                                                                                                                                                                                                                          |
| `--repo <path>`         | the job's repository URL            | A local clone to fetch into and check out from, instead of a cache of the job's `repo`                                                                                                                                                                                                                                                                                        |
| `--harness-file <yaml>` | none                                | Custom harnesses (the `agents.runners` format), the runner operator's own: never the repo's                                                                                                                                                                                                                                                                                   |
| `--once`                |                                     | Claim at most one job, run it, exit (0 when it succeeded, 1 when it failed, 3 when unreachable)                                                                                                                                                                                                                                                                               |
| `--server <url>`        | `$VGATE_SERVER`, else enrolled      | Which server, as `vgate runner status`                                                                                                                                                                                                                                                                                                                                        |

### Sandbox

Two kinds of untrusted code run in a job: the agent, and the pull request's own code (its tests, app and stack script),
which the re-check starts. Neither may read the runner's key (rule 1). **Docker is the default and the only trusted
mode**:

- The agent runs in a container of `--image` that mounts only its checkout (`/workspace`).
- Every re-check runs in a container of `--image` too: `vgate runner check gate|tests` against a fresh checkout
  (`/workspace`) and a fresh, empty staging directory of the runner's (`/vgate-out`). It runs `vgate up`, `vgate gate`,
  `vgate down`, or only the agent's tests (`--files` passed as a JSON array, never comma-joined), and writes
  `check.json`, Playwright's JUnit reports (`playwright-api.xml`, `playwright-faults.xml`) and `gate/*.log` to staging.
- `vgate runner serve` refuses to run as root (uid 0) so containers never run with `--user 0:0`. Containers run with
  `--cap-drop ALL`, `no-new-privileges`, a pids and memory limit, as the runner's unprivileged uid, `HOME=/tmp`.
  Their environment is an allowlist passed through a temporary `0600` `--env-file` (removed immediately after exit) so
  container variables never appear on a command line and never override the host `docker` CLI's own `DOCKER_HOST`: for
  the agent the model keys and settings (`ANTHROPIC_*`, `CLAUDE_*`, `OPENAI_*`, `CODEX_*`, `GEMINI_API_KEY`,
  `GOOGLE_API_KEY`, `XAI_API_KEY`, `DEEPSEEK_API_KEY`, `MISTRAL_API_KEY`, `OPENROUTER_API_KEY`), proxies,
  `LANG`/`LC_*`/`TZ`, `--pass-env`, `VGATE_AGENT_JOB` and `CI`; for a re-check only `CI` (and `DOCKER_HOST` when
  `--docker-host` is given). No `VGATE_*` credential, `DOCKER_*` variable, judge secret (`withoutJudgeSecrets`) or
  coordinator token (`GITHUB_TOKEN`, `AWS_*`, ...) is ever passed to the agent container, whatever `--pass-env` says.
- **Networking.** Re-check containers default to `--network none` (loopback only, no external egress). When
  `--docker-host` is given, re-check containers use `--network` (default `bridge`) so they can reach the dedicated
  daemon; point `--network` at a dedicated Docker network that can reach only that disposable daemon and blocks cloud
  metadata and internal LAN ranges. For the agent container, default `bridge` can reach cloud IMDS
  (`169.254.169.254`) and host RFC1918 networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`). In production, run
  the agent on an egress-restricted Docker network (for example, a dedicated bridge subnet with `DOCKER-USER` iptables
  rules dropping `169.254.169.254/32`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` and IPv6 link-local/IMDS, or an
  `--internal` network with an allowlisting egress proxy for your model API) and pass `--network <name>`.
- The host runner, which holds the key, reads `vgate.yaml` and `service.yaml` strictly from git's object store (tree
  entry mode `100644`/`100755` only; symlinks `120000` and submodules `160000` are refused, and YAML/JSON parse errors
  are sanitized to `file X is not valid YAML (line N)` so file contents are never echoed). From staging, a re-check
  container must exit `0` and not be timed out or aborted before `check.json` is read; any non-zero exit, timeout,
  abort, or evidence collection error (such as `EEXIST`/`COPYFILE_EXCL`) fails the re-check as an execution error
  (never `PASS+NOTES`). Only regular files inside staging are read: `check.json` (validated, 8 MiB at most),
  `junit/playwright-api.xml`, `junit/playwright-faults.xml` (never every `*.xml`), and `gate/*.log`. JUnit XML is
  parsed safely so `<![CDATA[...]]>`, `<system-out>`, and `<system-err>` payloads cannot inject `<testcase>`,
  `<failure>`, or `<skipped>` elements. Then it signs and pushes.

**The image** must carry `vgate` (the runtime hydrated, so a job installs nothing), Node, pnpm, Playwright's browsers,
`bash`, `git`, and the harness the runner uses with its CLI on `PATH`. `deploy/runner.Dockerfile` builds one from
ci/Dockerfile's judge with Chromium, Claude Code and Codex. Claude Code in a container logs in with `ANTHROPIC_API_KEY`
(the host's login in `~/.claude` is not mounted). A service whose stack is a declared Docker environment needs a
Docker daemon: the runner mounts no socket (that would hand the code under test the host). Give one with
`--docker-host tcp://<host>:<port>` (or `ssh://`): the re-check containers, and only they (never the agent's), get it as
`DOCKER_HOST` via `--env-file` and run on `--network` so they can reach it. It **must be a dedicated, disposable
daemon** (a Docker-in-Docker container or a throwaway VM, reset between jobs): the pull request's code controls it
fully. The runner refuses a socket (`unix://...`, `/var/run/docker.sock`) and the daemon this machine's own docker
client uses (`DOCKER_HOST`, or the current context's endpoint, normalized across `localhost` / `127.0.0.1` / `::1` and
default ports `tcp:2375` / `ssh:22`). The service's `baseUrl` must reach the ports that daemon publishes. CI builds the
image and runs the real-container re-check on every change (`.github/workflows/ci.yml`, job `runner image`).

**`--unsafe-worktree`** runs both, the agent and the pull request's code, directly as the runner's user, in worktrees.
That exposes everything that user can read: an enrolled key in `~/.config/vgate/runners/` (with `VGATE_RUNNER_KEY` in
the environment instead, the agent's environment is stripped of it, but the code under test, a child of the runner,
could still read the runner's own process memory and files), `~/.ssh`, cloud credentials, other checkouts. A process
the agent detaches from its process group (`setsid`) outlives the job. Use it only on a throwaway machine with a
throwaway key. It prints a warning at start on stderr, `--json` or not, and every claim says `sandbox:
unsafe-worktree`, recorded on the job (`Job.runner.sandbox`) and in the audit. `--sandbox worktree` without it is a
usage error.

### What one job does

1. **Claim** (`POST /runners/jobs/claim`, signed like `POST /bundles`), naming the kinds, the harness, the model, the
   family and the sandbox (`docker` or `unsafe-worktree`). No job: wait 15 s and ask again (`--once`: exit 0).
2. **Check out.** The job's `repo` is cloned bare into `~/.cache/vgate/runner-repos/<hash>.git` (https, ssh,
   `git@host:`, `file://` or an absolute path; never `ext::`), or `--repo` is fetched into; every git runs without
   hooks or fsmonitor and never prompts. The commit is fetched by id, or for a pull request with
   `refs/pull/<n>/head`. verify-pr works on `headSha` against `baseSha`, or the merge base with the default branch
   when the job names none; reproduce-bug works on `commitSha`, or the default branch's head. Each checkout is a
   detached worktree under the temp dir (`vgate-job-<id>-agent-*` for the agent's, `vgate-job-<id>-runner-*` for the
   runner's), never anyone's working tree.
3. **The agent** works in its own checkout, in a container (or, `--unsafe-worktree`, through `runAgent` in its own
   process group), for at most the job's `maxMinutes`. Its prompt is the playbook (`skills/vgate-agent-verify-pr`,
   `skills/vgate-agent-reproduce-bug`: only tests are evidence, new files under the service's tests directory titled
   `[AGENT-<job id's first 8>]`, iterate with `vgate gate`, never touch existing tests or app code, a JSON summary on
   the last line) and the job: the commit, the services, the files the pull request changes, and the focus or bug
   report wrapped in `<untrusted_input>` (`<` and `>` escaped so it cannot close the block, capped at 8,000
   characters; instruction-like passages are flagged in the prompt and become a note). A verify-pr job may also carry
   `input.profileDiff`: the text of a failed `vgate resources` run's `profile-diff.json`
   ([resources.md](resources.md#profiles), `vgate.profile-diff/1`, at most 64 KiB, refused by the server otherwise). The
   runner writes it to `.vgate-input/profile-diff.json` in the agent's checkout (a directory vgate hands in, never taken
   back as the agent's change) and lists the functions that got more expensive in the prompt as untrusted data, only
   the known fields of the file, escaped like the focus. A profile explains where a regression is; it is never a
   verdict. The server does not attach a diff to a job on its own: whoever queues the job passes it.
4. **Heartbeats** every 30 s, from the claim to the finish, report the spend once known. `continue: false` (cancelled,
   stopped, a budget spent) or a 404/409 stops the agent at once: its container is removed (`docker rm --force`), or
   its whole process group gets SIGTERM, then SIGKILL. The same abort signal is passed into `push()`, aborting before
   bundle completion and before finishing the job as succeeded if a stop arrives during upload.
5. **The runner's own re-check.** What the agent left is inspected without following symlinks and staged into a per-job
   temporary index and `GIT_OBJECT_DIRECTORY` outside the checkout (with the runner's own git directory for that
   worktree, never the checkout's `.git`) so agent blobs never enter the shared bare repository cache. File types and
   sizes are checked via `lstat` before staging. Only new regular test files matching `/\.(spec|test)\.[cm]?[jt]sx?$/`
   under `<servicesDir>/<service>/tests/` are taken (50 files, 512 KiB each at most; path segments `node_modules`,
   leading `.` segments, and commas are refused); symlinks, submodules, non-regular files, and oversized files are
   refused and named in a note; every other change (application code, configuration, a `verification.json` of its own)
   is ignored and listed in a note, and so is a change to an existing test. The agent's checkout is then removed. The
   runner's own directory (checkouts, reports, the index) is created only after the agent stopped, apart from the
   agent's, so nothing can be planted in it. In fresh checkouts that hold the commit plus those files (written without
   following any link a commit may hold), with the re-check reading only Playwright's configured JUnit files
   (`playwright-api.xml`, `playwright-faults.xml`) and matching exact test paths (`casesFor`) with pessimistic
   aggregation of duplicate `(file, title)` cases (`fail` > `error` > `pass`):
   - **verify-pr**: `vgate up`, `vgate gate`, `vgate down` runs on a clean checkout of the head for every service the
     change affects (computed from git blobs) and every service the agent wrote tests for. Separately, the agent's test
     files run **identically** on the head and on the base — through the same `checks.tests` path, the same environment,
     and the same checkout directory path — so head and base cannot be told apart except by the app's behaviour. Per
     test: `head` and `base` = `pass`, `fail` or `error` (did not run). `evidenceBacked` = some agent test fails on the
     head and passes on the base. Verdict `FAIL` when evidence-backed, else `PASS+NOTES` when there is any note (an
     agent concern, a test failing on both, a gate failing without the agent's tests, a budget overrun, ignored changes,
     no test written), else `PASS`.
   - **reproduce-bug**: only the agent's test files, against the app built from the commit. A failing test is a
     reproduction (`REPRODUCED`); all passing is `NOT-REPRODUCED`; none ran is `ERROR`.
     The agent's closing JSON line is never read as a verdict: its `summary` and `concerns` become notes.
6. **Evidence.** `verification.json` or `reproduction.json` (the shapes above, plus `verdict`, `summary`, the
   per-service `gate` verdicts and, for a reproduction, every test it ran), signed when `VGATE_SIGNING_*` is set, in a
   reports directory of the runner's own, with `agent/tests/**` (the agent's files, `report`), `agent/transcript.log`
   (the last 64 KiB of the agent's output, `log`) and the re-check's JUnit and logs. Pushed as one bundle with
   `job.id`; a verification also with `pullRequest` (number and head), change `pr-<n>`, stage `pr`; a reproduction with
   no change, stage `agent`. The harness's spend goes in `cost`.
7. **Finish** (`POST /runners/jobs/{id}/finish`) with the bundle id, the outcome, `evidenceBacked` or `reproduced`, and
   the spend. Anything that goes wrong (a checkout, a push the server refuses) is a finish of state `failed` with the
   reason; the checkouts go either way.

SIGINT or SIGTERM stops the agent, finishes the current job as `failed` with `runner stopped`, removes its checkouts
and exits (a second signal exits at once).

### The agent's environment

In a container: the allowlist above (Sandbox). With `--unsafe-worktree`: the runner's environment minus the judge's
secrets (`withoutJudgeSecrets`: `VGATE_SIGNING_*`, `VGATE_RUNNER_KEY*`, `VGATE_ENROLL_TOKEN`, `VGATE_OIDC_*`,
`VGATE_FACTORY_TOKEN`, `VGATE_WEBHOOK_SECRET*`, `VGATE_ALLOW_AUTONOMY`, `VGATE_READ_TOKEN`, `VGATE_ID_TOKEN`,
`ACTIONS_ID_TOKEN_REQUEST_TOKEN`) and minus the coordinator's tokens
(`GITHUB_TOKEN`, `GH_TOKEN`, `GITLAB_TOKEN`, `CI_JOB_TOKEN`, `AWS_*`, `GCP_*`, `GOOGLE_APPLICATION_CREDENTIALS`,
`SLACK_*`, `LINEAR_*`, `JIRA_*`, `SENTRY_*`, `STRIPE_*`, `*_WEBHOOK_SECRET`, `*_ADMIN_TOKEN`, `*_BOT_TOKEN`); everything
else passes through. Either way the agent gets `VGATE_AGENT_JOB=<job id>` and `CI=1`, and finds its model key as the
harness expects (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...).

For Claude Code a job runs `claude -p <prompt> --output-format json --permission-mode acceptEdits --allowedTools
Read,Edit,Write,Glob,Grep,Bash(vgate:*),Bash(npx playwright:*),Bash(git status:*),Bash(git diff:*),Bash(git log:*)
--max-budget-usd <job budget>`: the JSON envelope's `total_cost_usd` is the spend (parsed only for Claude Code with
`--output-format json`, never from other harnesses' raw output), and the agent may edit files and run vgate, nothing
else. Other harnesses run their usual headless command and report no spend (`cost` absent, never 0).
