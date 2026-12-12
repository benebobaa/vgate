/**
 * vgate: the command line of the verification gate. Its first user is an agent, so every command answers with one
 * result envelope (`--json`), a meaningful exit code and the commands to run next, and none of them ever prompts.
 *
 *   pnpm exec tsx cli/main.ts <command>     from source
 *   dist/vgate <command>                    the compiled binary (cli/build.ts)
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, str } from '../framework/cli/args.ts';
import { loadService } from '../framework/config.ts';
import { inventorySkeleton } from '../framework/inventory.ts';
import { durationMs, PROJECT_FILE, type ProjectConfig } from '../framework/project.ts';
import { affected } from './affected.ts';
import { compat } from './compat.ts';
import { configCheck } from './config-check.ts';
import { migrations } from './migrations.ts';
import { mutate } from './mutate.ts';
import { load } from './load.ts';
import { dast } from './dast.ts';
import { resources } from './resources.ts';
import { invariants, parseOnly } from './invariants.ts';
import { drift } from './drift.ts';
import { record } from './record.ts';
import { push } from './push.ts';
import { promote, releaseCreate, repeatedFlag } from './release.ts';
import { auditAnchor, auditVerify } from './audit.ts';
import { evidenceVerify } from './evidence.ts';
import { receipt } from './receipt.ts';
import { enroll, runnerStatus } from './runner.ts';
import { parseKinds, serve } from './runner-serve.ts';
import { runnerCheck } from './runner-checks.ts';
import { simAgentCheck, simAgentServe } from './sim-agent.ts';
import { incidentAdd, incidentReport } from './incident.ts';
import { criteriaCheck, criteriaList, criteriaReport } from './criteria.ts';
import { criteriaImport } from './criteria-import.ts';
import { canary, parseDuration } from './canary.ts';
import { smoke } from './smoke.ts';
import { decide, DECISION_FILE } from './decide.ts';
import { doctor } from './doctor.ts';
import {
  benchmarkCommand,
  evalCommand,
  factoryCommand,
  formalCommand,
  lintCommand,
  maintainCommand,
  maturityCommand,
  mcpCommand,
  metricsCommand,
  resumeCommand,
  shipCommand,
  statechartCommand,
  stopCommand,
  verifyCommand,
} from './factory-commands.ts';
import { gate, STEPS, VERDICT_FILE } from './gate.ts';
import { journeyDownCommand, journeyStatusCommand, journeyUpCommand } from './journey-env.ts';
import { JOURNEY_STEPS, journeyGate } from './journey-gate.ts';
import { GUARD_FILE, guard } from './guard.ts';
import { hook, hooks, parseHookEvent } from './hook.ts';
import { HOOK_EVENTS } from '../packages/adapters/hook-protocol.ts';
import { init } from './init.ts';
import { CLI, emit, EXIT, UsageError, type Result } from './output.ts';
import { listServices, requireProject, resolveService } from './project.ts';
import { currentRuntime } from './runtime.ts';
import { risk } from './risk.ts';
import { skills } from './skills.ts';
import { stack, STACK_ACTIONS, type StackAction } from './stack.ts';
import { checkPin, installCommand, VERSION } from './version.ts';

const BOOLEANS = [
  'json',
  'fix',
  'dry-run',
  'yes',
  'quiet',
  'help',
  'version',
  'force',
  'write',
  'smoke',
  'all-tests',
  'test',
  'update-ratchet',
  'skip-native',
  'verify-mutation',
  'resync',
  'production-tuned',
  'allow-unverified',
  'print-env',
  'token-stdin',
  'allow-insecure-http',
  'once',
  'unsafe-worktree',
  'check',
  'hardware',
  'profile',
  'report',
  'replay',
] as const;

/** Everything `help` says, as data: `help --json` is how an agent discovers the tool. */
const CATALOGUE = {
  name: CLI,
  about:
    'Vendor-agnostic deterministic verification gate and guardrail CLI for AI coding agents: guardrails, live verification, expectation guard, cross-vendor verifier, and MCP.',
  commands: [
    {
      name: 'init',
      usage: `${CLI} init [--service <name>] [--ci github|gitlab] [--agents <list>] [--packs <list>] [--force]`,
      about: `Make the current directory (or --root) a vgate project: ${PROJECT_FILE} pinned to this version, one service's skeleton, .gitignore entries, the agent skills, a pointer in AGENTS.md/CLAUDE.md, and with --ci the CI template. Never overwrites a file without --force.`,
    },
    {
      name: 'doctor',
      usage: `${CLI} doctor [--service <name>] [--fix] [--hardware]`,
      about:
        'Is this machine and project ready to run the gate? Every failed check names its fix; --fix runs the ones that only touch this project. --hardware also lists the attached real Android devices and which hardware entry each would serve.',
    },
    {
      name: 'hook',
      usage: `${CLI} hook --event ${HOOK_EVENTS.join('|')} [--harness <id>]`,
      about:
        'One hook call from a coding-agent harness: allow or deny it from the evidence already on disk (a verdict for this commit and tree), append the tool call to the trail, and refresh the signed author claim. Answers in the harness protocol; exit 0 allows, non-zero denies. Runs inside the agent, so it is feedback, not the trust decision (docs/hooks.md).',
    },
    {
      name: 'hooks',
      usage: `${CLI} hooks install|status|uninstall [--harness <id>] [--dry-run] [--allow-unverified]`,
      about:
        'Wire the vgate hook into a harness (claude, dsh, codex, cursor, opencode, amp, agy, pi, omp, grokbot). Merges into existing config without clobbering other tools, refuses to write a format it has not verified, and reports the enforcement level it bought.',
    },
    {
      name: 'skills',
      usage: `${CLI} skills list|install [<skill>...] [--dir <skills dir>] [--agents <list>] [--packs <list>] [--dry-run]`,
      about:
        'The agent skills carried by this build. install writes them to <cwd>/.claude/skills (or --dir) or projects across --agents (agy,claude,cursor,codex,opencode,pi,omp,grokbot); it works outside a project.',
    },
    {
      name: 'services',
      usage: `${CLI} services`,
      about: 'The services this project can verify.',
    },
    {
      name: 'up',
      usage: `${CLI} up --service <name> [--hardware] | --journey <name>`,
      about:
        "Start the service's local stack or the journey's sealed environment and wait until it is healthy. For a mobile service, --hardware (or VGATE_MOBILE_HARDWARE=1) also claims its real Android devices (mobile.android.hardware).",
    },
    {
      name: 'status',
      usage: `${CLI} status --service <name> | --journey <name>`,
      about: 'Whether the stack or journey environment is up and which build it runs.',
    },
    {
      name: 'gate',
      usage: `${CLI} gate --service <name> [--steps ${STEPS.join(',')}] [--hardware] | ${CLI} gate --journey <name> [--env local|<env>] [--member-digest <member>=<sha256:...>]... [--steps ${JOURNEY_STEPS.join(',')}]`,
      about: `Run the service or cross-service journey gate (every step, even after a failure) and write the verdict to ${VERDICT_FILE}. --steps runs a subset; such a verdict is marked incomplete.`,
    },
    {
      name: 'guard',
      usage: `${CLI} guard [--service <name>] --base <git ref>`,
      about: `Compare expectations (contract, plan, service.yaml, known failures, tests, guardrails, ratchets, quarantine, gate machinery) of the working tree with a base ref: auto when nothing was weakened, needs-human (exit 1) otherwise. Omit --service for repo-level guard. Writes ${GUARD_FILE}.`,
    },
    {
      name: 'affected',
      usage: `${CLI} affected --base <git ref>`,
      about:
        "The services a change can break: files changed since the merge base with --base (commits, uncommitted and untracked), mapped through each service's own directory and its `paths:` in service.yaml. Lists deleted services too.",
    },
    {
      name: 'risk',
      usage: `${CLI} risk --base <git ref>`,
      about:
        'How risky the change is (low, medium, high) from the paths it touches: the `risk:` rules of vgate.yaml, or the built-in rules (migrations, auth, money, secrets, CI, infrastructure high; dependencies, containers, contracts medium). The judge files are always high.',
    },
    {
      name: 'decide',
      usage: `${CLI} decide --base <git ref> --evidence <dir> [--details-url <url>]`,
      about: `The pull request's verdict from the gate and guard reports under --evidence: merge (exit 0), needs-approval or blocked (exit 1). Missing or stale evidence never passes. Writes ${DECISION_FILE} and reports/decision.md (the PR comment).`,
    },
    {
      name: 'compat',
      usage: `${CLI} compat --service <name> [--environment <name>]`,
      about:
        "Does the service's contract still serve the clients of the version deployed in each environment of vgate.yaml's `deploy:` (a git ref such as tag:v*, or the live contract URL)? Exit 1 when it breaks something they rely on, 3 when the deployed contract cannot be read.",
    },
    {
      name: 'config-check',
      usage: `${CLI} config-check --service <name> [--environment <name>] [--base <git ref>]`,
      about:
        "Does each environment of `deploy:` provide every key in the service's `config.required`? Reads key names only (dotenv, Kubernetes ConfigMap/Secret/env, key lists), never values. Exit 1 when one is missing; --base marks the keys the change newly requires.",
    },
    {
      name: 'migrations',
      usage: `${CLI} migrations --service <name> --base <git ref>`,
      about:
        "Are the change's database migrations safe to deploy? Lints the added migrations (PostgreSQL: squawk), applies the merge base's migrations, its seed and the change's in a sealed environment, undoes and re-applies them when `down` is configured, and runs the deployed (merge-base) app on the migrated schema against its own read-only tests. Writes reports/migrations.json for decide. Exit 1 when blocked or a human must look.",
    },
    {
      name: 'smoke',
      usage: `${CLI} smoke --service <name> --env <environment>`,
      about:
        "After a deploy: runs the service's smoke subset (service.yaml `smoke:`, or the plan's read-only scenarios) against a deployed environment. In an environment that is not disposable the client refuses every request that is not read-only before it is sent, unless `allowWrites` lists it. Zero tests run is a failure. Writes reports/smoke.json.",
    },
    {
      name: 'canary',
      usage: `${CLI} canary --service <name> --env <environment> [--for 10m] [--every 30s] [--on-fail '<rollback command>'] [--smoke]`,
      about:
        'While a new version takes traffic: polls the metrics of `environments.<env>.canary` (Prometheus or an HTTP JSON endpoint) against their limits and baseline. Exit 0 healthy, 1 breach (runs --on-fail once), 3 metrics unreadable (never a pass, no rollback).',
    },
    {
      name: 'mutate',
      usage: `${CLI} mutate --service <name> --base <git ref> [--budget 20] [--timeout 10m] [--all-tests]`,
      about:
        "Do the tests catch bugs in the code this change touched? Plants one small bug at a time in the changed lines (comparisons, boundaries, conditions, flags, arithmetic, negation, numbers, returned text), rebuilds and restarts the app in a scratch copy, and runs the service's tests: score = caught / (caught + survived). Lists each survivor with the scenario that would catch it. Writes reports/mutation.json for decide (policy.mutationScore). Exit 1 below the policy.",
    },
    {
      name: 'resources',
      usage: `${CLI} resources --service <name> --base <git ref> [--rounds 5] [--timeout 20m] [--attribution test|round] [--profile]`,
      about:
        "Does the change make the service slower, hungrier or leaky? Runs the service's API tests (or budgets.workload.grep) against the merge base's app and the change's, side by side in scratch copies, one warm-up and then alternating measured rounds, and samples each app's processes: file descriptors, outbound TCP connections, threads, memory, CPU, p95 latency and response size per operation, and the work behind each call: database statements (Postgres, MySQL, MariaDB) and calls to stubbed dependencies, per round and per operation or test (N+1 queries, a second provider call). Reads a manifest's requests and limits against the peak the tests used as advice that never blocks. With budgets.profile (or --profile) it captures a CPU and an allocation profile of each side in one extra round (JFR, pprof, V8, py-spy) and names the functions that got more expensive: in reports/resources/profile-diff.json, in differential flame graphs, and as `explainedBy` on the latency, CPU and memory findings it explains; profiles never decide. Judges by the stricter of the base's and the change's `budgets:` in service.yaml. Writes reports/resources.json for decide (policy.resources). Exit 1 regressed, breach or inconclusive; 0 pass or the change touches none of the service's code.",
    },
    {
      name: 'invariants',
      usage: `${CLI} invariants --service <name> [--env <environment>] [--only ID,...] [--json]`,
      about:
        "Do the service's data rules hold? Evaluates <service dir>/invariants.yaml: each invariant is a read-only SQL query over the service's own database that returns the rows violating a rule (zero rows = holds). Every query runs on its own connection in a READ ONLY transaction the database enforces and always rolls back; outside a sealed environment the report shows counts only, never row values (use a SELECT-only role, ideally on a replica). An error or timeout is inconclusive, never a pass. Writes reports/invariants.json and invariants.md for decide. Exit 0 pass or no invariants; 1 violated, inconclusive or a partial run (--only); 3 the sealed environment is not up.",
    },
    {
      name: 'load',
      usage: `${CLI} load --service <name> [--scenario a,b] [--env <environment>]`,
      about:
        "Does the service hold its latency and error budget at the traffic it must carry? Runs the scenarios of the service's load.yaml with k6 (the pinned official image, as a separate container on a private network next to the app only): each at its declared arrival rate for its declared window after a 10 s warm-up, against its p95, p99 and error-rate budgets, judged only from what k6 measured. Starts a sealed environment of its own and removes it; a shared environment needs allowLoad: true and is recorded as not sealed. Writes reports/load.json (and load.md) for decide. Exit 1 on a breach or an inconclusive run (the load could not be produced, a scenario was not run); 0 pass or no load.yaml; 3 not ready.",
    },
    {
      name: 'dast',
      usage: `${CLI} dast --service <name> [--json]`,
      about:
        "Does the running service give an attacker anything OWASP ZAP can find? Starts the service's sealed environment, runs ZAP (pinned image) on its network only: the API scan from the vendored OpenAPI contract, anonymous and as each user of dast.yaml, plus the baseline scan of a ui: service's pages. A High or Medium alert not accepted in dast.yaml (with a reason and an end date) is a breach; a cut, crashed or empty scan is inconclusive. Active attacks run only in a disposable sealed environment: any other is refused. Writes reports/dast.json (and ZAP's own reports under reports/dast/) for decide. Exit 1 unless pass or not-applicable.",
    },
    {
      name: 'incident',
      usage: `${CLI} incident add --service <name> --title "<what escaped>" [--ticket <id>] [--evidence <request id, curl or http-calls.json>] [--missed-by spec-gap|missing-scenario|stub-drift|environment|not-testable] [--reason <why not testable>] | ${CLI} incident report [--service <name>]`,
      about:
        'The learning loop. add records a bug that escaped to production as <service dir>/incidents/INC-<n>.yaml and its scenario in the plan; from then on the coverage step fails until a test titled [INC-<n>] guards it (not-testable needs a reason). report: why escapes got through, and the share of testable ones the gate would catch today.',
    },
    {
      name: 'criteria',
      usage: `${CLI} criteria list --service <name> [--status draft|accepted|retired] | ${CLI} criteria check --service <name> | ${CLI} criteria report --service <name> [--format md|json|csv] | ${CLI} criteria import --service <name> (--from <file.csv|file.xlsx> [--sheet <name>] [--map <field>=<column>]... [--story-column <column>] [--prefix <STORY>] | --testrail <https://...> --project <id> [--suite <id>] [--section <id>] [--prefix <STORY>]) [--dry-run]`,
      about:
        'Acceptance criteria (docs/criteria.md): list criteria with their status and last validated gate state, check files under <service dir>/criteria/<STORY>.yaml without running tests, report the last gate run as Markdown, JSON or formula-safe CSV (exit 3 when missing or invalid), or import existing cases from CSV, XLSX or TestRail API v2 as drafts (idempotent; never edits accepted or retired criteria).',
    },
    {
      name: 'drift',
      usage: `${CLI} drift --env <environment> [--service <name>] [--dependency <name>]`,
      about:
        "Has a provider changed under its vendored contract? Asks each dependency's sandbox (http-stub, soap-stub, iso8583-stub, sftp) and holds every answer strictly to the vendored contract (OpenAPI, WSDL/XSD, ISO 8583 spec, file format). Exit 1 drift, 2 bad usage or missing SFTP hostKey, 3 a call not compared (unreachable, refused, unset secret, or no matching file). Writes reports/drift.json.",
    },
    {
      name: 'record',
      usage: `${CLI} record --env <environment> --service <name> --dependency <name>`,
      about:
        'Capture real sandbox answers as redacted example recordings under <service>/deps/recordings/<dependency>/<name>.json (vgate.recording/1) for http-stub, soap-stub, iso8583-stub and sftp. Re-validates after redaction and refuses any leaked secret or credential shape (exit 1, writing nothing). Undocumented answers are never saved; they go to reports/record/<dependency>.md as a proposed contract change (exit 1). Unreachable or refused calls exit 3.',
    },
    {
      name: 'inventory',
      usage: `${CLI} inventory --service <name> [--write]`,
      about:
        "The test plan's skeleton from the service's vendored contract: every operation and documented response, every judgement TODO. --write saves it as <service dir>/inventory.skeleton.yaml (never inventory.yaml).",
    },
    {
      name: 'down',
      usage: `${CLI} down --service <name> [--hardware] | --journey <name>`,
      about:
        "Stop the service's local stack or remove the journey's sealed environment. A mobile service's real devices are given back (settings restored, locks released), never deleted.",
    },
    {
      name: 'reset',
      usage: `${CLI} reset --service <name> --yes`,
      about: "DESTRUCTIVE: wipe the service's local test data and re-seed it. Refused without --yes.",
    },
    {
      name: 'lint',
      usage: `${CLI} lint [--test] [--config <file>] [--ratchet <file>] [--update-ratchet] [--skip-native] [--files a,b]`,
      about:
        'Run polyglot codebase guardrails (guardrails.yaml boundaries, banned patterns, comment caps, brownfield ratchets, native linters, AGENTS.md rule table). --test verifies every rule against its known-bad/known-good fixtures; --config/--ratchet let CI run trunk-pinned rules.',
    },
    {
      name: 'verify',
      usage: `${CLI} verify --base <git ref> [--mode auto|full|single|skip] [--verifiers 1] [--author-harness <h>]`,
      about:
        'Run an independent cross-vendor live-app verifier (defaults to 1 verifier) and write reports/verifier.json (signed when VGATE_SIGNING_KEY is set).',
    },
    {
      name: 'eval',
      usage: `${CLI} eval --spec <eval.json>`,
      about: 'Run blinded, anti-eval-awareness skill evaluations with transcript adherence auditing.',
    },
    {
      name: 'maintain',
      usage: `${CLI} maintain [--service <name>]`,
      about:
        'Read-only Feature Map drift audit (clean | changed | blocked). Strictly prohibited from editing product code.',
    },
    {
      name: 'formal',
      usage: `${CLI} formal [--verify-mutation] [--resync]`,
      about:
        'Run Tier-2 formal verification specs (TLA+, Lean, Bombadil): stale when the covered files changed since syncHash, non-vacuous by scratch mutation. --resync (after re-reading the models against the changed code) checks everything and, only if all pass with every mutation proven, writes the new syncHash values to vgate.yaml.',
    },
    {
      name: 'statechart',
      usage: `${CLI} statechart --input <spec.tla> [--output <file.mmd>] [--max-arrows 20]`,
      about: 'Render a best-effort Mermaid statechart from a TLA+ specification or DOT graph.',
    },
    {
      name: 'benchmark',
      usage: `${CLI} benchmark --baseline "<cmd>" --candidate "<cmd>" --limiter "<why>" [--runs 5] [--production-tuned]`,
      about: 'Run alternating A/B performance trials under the 7-question Explain-the-Number rigor checklist.',
    },
    {
      name: 'ship',
      usage: `${CLI} ship patch-id --base <ref> | rebase-check --rebases <n> | plan --stack <stack.json>`,
      about:
        'Merge-queue helpers: semantic Patch-ID, 3-rebase ceiling check, and bottom-up contiguous stacked landing plan.',
    },
    {
      name: 'maturity',
      usage: `${CLI} maturity [--require 1..5]`,
      about:
        'Evaluate the 5-phase maturity report (Phases 1-3 advisory; Phases 4-5 require out-of-band VGATE_ALLOW_AUTONOMY=1 to override).',
    },
    {
      name: 'metrics',
      usage: `${CLI} metrics record --kind <kind> [...] | ${CLI} metrics report [--days 30] [--format text|json|html|otel]`,
      about:
        'Local-first 5-KPI engineering ledger (accepted fixes, review time, rework, revert/escaped defects, cost/change).',
    },
    {
      name: 'factory',
      usage: `${CLI} factory serve|status|audit|dispatch [...]`,
      about:
        'Self-hosted Layer 1 outer-loop control plane: credential-isolated workers, untrusted signal framing, and hourly side-effect audits.',
    },
    {
      name: 'stop',
      usage: `${CLI} stop [--reason "<why>"]`,
      about: 'Emergency zero-writes stop switch: halts all factory dispatches and worker writes immediately.',
    },
    {
      name: 'resume',
      usage: `${CLI} resume`,
      about: 'Clear the zero-writes stop order and allow factory dispatches to resume.',
    },
    {
      name: 'mcp',
      usage: `${CLI} mcp`,
      about: 'Start vgate as a stdio JSON-RPC 2.0 MCP server for any MCP-capable coding agent.',
    },
    {
      name: 'runner',
      usage: `[VGATE_ENROLL_TOKEN=<token>] ${CLI} runner enroll --server <url> [--token-stdin | --token <token>] [--name <name>] [--print-env] [--force] [--allow-insecure-http] | ${CLI} runner status [--server <url>] | ${CLI} runner serve --harness <id> [--model <m>] [--kinds verify-pr,reproduce-bug] [--max-parallel 1] --image <image> [--network <mode>] [--pass-env A,B] [--docker-host tcp://<dedicated daemon>] [--unsafe-worktree] [--repo <path>] [--harness-file <yaml>] [--once] [--server <url>]`,
      about:
        "Make this machine (or a CI job) a runner of a vgate server. enroll generates an Ed25519 key pair, sends only the public key with a one-time enrolment token (from VGATE_ENROLL_TOKEN or --token-stdin; --token works but shows in ps and shell history), and keeps the private key in ~/.config/vgate/runners/<host>.json (0600); --print-env stores nothing and prints VGATE_SERVER, VGATE_PROJECT_SLUG, VGATE_RUNNER_KEY_ID and VGATE_RUNNER_KEY for CI secrets. status checks the key with the server (signed request): runner, project, revoked. serve is an agent runner (docs/agents.md): it claims verify-pr and reproduce-bug jobs, lets the harness's agent write tests in a checkout of the commit, and re-runs only the agent's new tests itself (head and base, or the commit); the agent and every re-check run in containers of --image (deploy/runner.Dockerfile) that see only the checkout and get no key, judge secret or coordinator token (--sandbox worktree is refused; --unsafe-worktree runs them as this user and warns); heartbeats every 30 s (stopping the agent when told), and pushes signed vgate.verification/1 or vgate.reproduction/1 evidence with the job's id; --once claims at most one job; SIGINT/SIGTERM finish the current job as failed and remove its checkouts. https only, except to localhost or with --allow-insecure-http. Works outside a project.",
    },
    {
      name: 'sim-agent',
      usage: `${CLI} sim-agent serve --config <sims.yaml> [--listen 127.0.0.1:8737] [--poll-ms 1000] | ${CLI} sim-agent check --config <sims.yaml>`,
      about:
        "The agent for OTP by SMS at a stage gate (docs/otp.md): runs on a Linux box next to USB modems that ModemManager manages, reads the SMS that reach their SIMs with mmcli (-J), keeps them in memory only (at most 1 hour and 1000 per SIM) and deletes each from the modem once stored. serve answers a small JSON API (plain HTTP, 127.0.0.1:8737 by default; put your own TLS proxy in front to reach it from elsewhere): every request needs Authorization: Bearer <VGATE_SIM_AGENT_TOKEN> (at least 32 characters); a test leases one SIM exclusively for 30-3600 s and reads the messages that arrived after the lease began. sims.yaml names each SIM's modem (index or equipment identifier) and its own number. check is doctor for the agent: mmcli present, modems found, each configured SIM's modem present and registered, token set (exit 0, or 3 when not ready). Never prints a message, a sender or the token. Works outside a project; not yet run against a real modem.",
    },
    {
      name: 'push',
      usage: `${CLI} push [--reports <dir>] [--server <url>] [--project <slug>] [--stage <name>] [--kind <kind>] [--service <name> | --journey <name>] [--build-digest <digest>] [--change <id>] [--cost-usd <n>] [--cost-input-tokens <n>] [--cost-output-tokens <n>] [--cost-agent <name>] [--job <id>] [--oidc github|gitlab [--audience <aud>]] [--dry-run] [--allow-insecure-http]`,
      about:
        "Send the evidence vgate wrote to the reports directory to a vgate server: one bundle per document (verdict, journey verdict, guard, decision, resources, mutation, migrations, smoke, canary, verification, reproduction) with its screenshots, videos, traces, logs and JUnit, signed with the runner key; only the blobs the server lacks are uploaded, and pushing the same document again keeps one run. Reads only the files vgate writes, never a symlink or a file git tracks. Each bundle names its change (pr-<n>, mr-<n> or the branch; --change overrides) and whether it is a revert; --cost-* (or VGATE_AGENT_COST_USD, _INPUT_TOKENS, _OUTPUT_TOKENS, VGATE_AGENT_NAME) records what the agent's work cost, on one bundle of the push; --job <id> names the agent job the evidence answers. --oidc github|gitlab signs with a short-lived credential the server gives for the CI job's own OIDC token (no stored key; needs --server and --project, or VGATE_SERVER and VGATE_PROJECT_SLUG). --reports pushes a downloaded artifact and needs no project. Push from a separate job that never runs the pull request's code (docs/push.md). --dry-run prints the manifests and sends nothing. Exit 1 when a bundle was refused, 3 without credentials or a reachable server.",
    },
    {
      name: 'release',
      usage: `${CLI} release create --version <v> --build <service>=sha256:<64 hex> [--build ...] [--commit <sha>] [--change <id>] [--oidc github|gitlab [--audience <aud>]] [--server <url>] [--project <slug>] [--allow-insecure-http]`,
      about:
        "Record a release on the vgate server: a version, the commit (full length; default HEAD) and one image digest per service (--build is repeatable), with a signed runner request (an enrolled runner's key, VGATE_RUNNER_KEY, or --oidc: the CI job's OIDC token traded for a short-lived credential, docs/push.md). A release never changes: the same content again is a no-op, other content under the same version is refused. The server answers from its stage ladder (docs/stages.md). Exit 1 when refused (a conflict, no ladder, a CI identity without canCreateReleases), 2 for a bad flag, 3 without credentials or a reachable server.",
    },
    {
      name: 'promote',
      usage: `${CLI} promote --release <v> --to <stage> [--check] [--oidc github|gitlab [--audience <aud>]] [--server <url>] [--project <slug>] [--allow-insecure-http]`,
      about:
        "Promote a release to the next stage of the ladder when its evidence allows (docs/stages.md): the server judges from the decisions on the release's digests and the sign-offs, and refuses with the reasons (exit 1) when it is not eligible. --check only reads (GET with VGATE_READ_TOKEN, nothing signed, no key needed): exit 0 when the stage is promoted or eligible, 1 when not (reasons printed), 3 when the server cannot be reached. Without --check it records the promotion with a signed runner request (enrolled key or --oidc). A pipeline deploys only after this exits 0; vgate never deploys.",
    },
    {
      name: 'audit',
      usage: `${CLI} audit anchor --server <url> --out <dir> [--tsa <url> [--tsa-ca <pem>]] [--report [--location <label>]] | ${CLI} audit verify --server <url> --anchors <dir> [--tsa-ca <pem>] [--allow-insecure-http]`,
      about:
        "The server's audit log checked from outside it (docs/trust.md). anchor reads the chain's head with an audit token (VGATE_AUDIT_TOKEN, vga_..., made by an instance admin), checks the chain since the last anchor (from the genesis the first time), and writes audit-anchor-<seq>.json (vgate.audit-anchor/1: server, seq, hash, at) to --out: a directory your own job commits (vgate never pushes). Run it on a schedule from a CI the server's admins do not control: that separation is the point. --tsa sends the anchor's SHA-256 to an RFC 3161 time-stamp authority and keeps its response (.tsr) and request (.tsq) beside it, checking the imprint, nonce, status and (with --tsa-ca, the CA file you trust) the certificate chain; --report tells the server which head was anchored so trust receipts can show it. verify recomputes every entry hash itself from /audit/entries (never trusting the server's own /audit/verify) and requires every anchor to be part of that chain: exit 1 names the entry removed or edited, a chain truncated below an anchor, a rewritten hash or the wrong server, and, with --tsa-ca, any time stamp not shown to come from a TSA that CA trusts; 3 when the token is missing or the server cannot be reached; 2 without --server.",
    },
    {
      name: 'evidence',
      usage: `${CLI} evidence verify <run-id | dir> [--server <url>] [--keys <file>] [--save <dir>] [--replay --repo <dir>] [--allow-insecure-http]`,
      about:
        "Check one run's evidence without trusting the agent or the server (docs/trust.md). Downloads the bundle by run id (VGATE_READ_TOKEN) or reads a directory --save wrote, then prints one line per check, verified | failed | not verifiable: every file against the manifest's SHA-256 and size, the runner's Ed25519 signature over the manifest and over the upload request, each signed document, and that each verdict is bound to the commit, tree and service of the run. Keys come from --keys (a vgate.keys/1 file the operator publishes: key id, public key, validity dates, revocations) or, without it, the server's runner registry (GET /projects/<slug>/runner-keys), which only shows the evidence is intact. HMAC-signed evidence is never 'verified': only the holder of the secret can check it. --replay --repo <a clean checkout> clones the run's commit into a temporary directory, runs this same vgate version's gate for the service there and compares tests by name, steps, criteria states and guard findings (never timings). Exit 0 only when every check is verified.",
    },
    {
      name: 'receipt',
      usage: `${CLI} receipt <change> [--project <slug>] [--server <url>] [--allow-insecure-http]`,
      about:
        "The trust receipt of a change (vgate.trust-receipt/1, docs/trust.md): who wrote it (the agent's family and model when known), every run that judged it with its runner, signature and verdict, guard findings and who approved each, human sign-offs and overrides of an agent's failed verification, acceptance criteria, mutation scores, the audit entries about it and the anchor covering them. Read with VGATE_READ_TOKEN; --json prints the whole receipt. It is what the server holds or checked: re-check any run with evidence verify.",
    },
    { name: 'help', usage: `${CLI} help`, about: 'This catalogue.' },
    { name: 'version', usage: `${CLI} version`, about: 'The version of this build.' },
  ],
  flags: [
    { flag: '--json', about: 'Print the result envelope as JSON on stdout and nothing else.' },
    { flag: '--quiet', about: 'Do not stream the output of steps and stacks to stderr (implied by --json).' },
    { flag: '--service <name>', about: 'The service; default: $SERVICE, or the only service of the project.' },
    {
      flag: '--journey <name>',
      about: 'A cross-service journey (docs/journeys.md); mutually exclusive with --service.',
    },
    { flag: '--env <name>', about: 'The environment in service.yaml or journey.yaml; default: $TEST_ENV, or local.' },
    {
      flag: '--root <dir>',
      about: `The project; default: the nearest parent of the cwd holding a ${PROJECT_FILE}.`,
    },
  ],
  exitCodes: [
    { code: EXIT.ok, meaning: 'Done; for gate: the verdict is pass.' },
    { code: EXIT.failed, meaning: 'The verification ran and said no: gate verdict fail, guard decision needs-human.' },
    { code: EXIT.usage, meaning: 'The call was wrong: unknown command, flag value, step or service.' },
    { code: EXIT.notReady, meaning: 'Nothing was verified: the machine, the project or the stack is not ready.' },
  ],
  result: {
    envelope: ['command', 'ok', 'exitCode', 'summary', 'data', 'next'],
    next: 'Commands to run next, most useful first.',
    verdictFile: VERDICT_FILE,
    guardFile: GUARD_FILE,
    decisionFile: DECISION_FILE,
  },
};

function help(): Result {
  return {
    command: 'help',
    ok: true,
    exitCode: EXIT.ok,
    summary: `${CLI} ${VERSION}: ${CATALOGUE.commands.length} commands; --json on any of them for machine-readable output`,
    data: { version: VERSION, ...CATALOGUE },
    next: [],
    text: [
      CATALOGUE.about,
      '',
      'Commands:',
      ...CATALOGUE.commands.flatMap((command) => [`  ${command.usage}`, `      ${command.about}`]),
      '',
      'Flags (any command):',
      ...CATALOGUE.flags.map((flag) => `  ${flag.flag.padEnd(18)}${flag.about}`),
      '',
      'Exit codes:',
      ...CATALOGUE.exitCodes.map((exit) => `  ${exit.code}  ${exit.meaning}`),
      '',
    ],
  };
}

/** A project pinned to another vgate: nothing is run, and the install command of its version comes next. */
function pinMismatch(command: string, project: ProjectConfig): Result | undefined {
  const pin = checkPin(project);
  if (pin.state !== 'mismatch') return undefined;
  return {
    command,
    ok: false,
    exitCode: EXIT.notReady,
    summary: `Nothing was run: ${pin.message}`,
    data: { pinned: pin.pinned, running: pin.running, project: project.root },
    next: [pin.fix ?? installCommand(pin.pinned)],
  };
}

async function run(argv: string[]): Promise<Result> {
  // `--version` prints this build's version, except for `release create --version <v>`, where it names the release.
  const asRelease = parseArgs(argv, BOOLEANS)._[0] === 'release';
  const args = parseArgs(argv, asRelease ? BOOLEANS.filter((flag) => flag !== 'version') : BOOLEANS);
  const [command, ...rest] = args._;
  const envName = str(args.env, process.env.TEST_ENV ?? 'local') ?? 'local';
  const live = args.json !== true && args.quiet !== true;

  if ((args.version === true && command !== 'release') || command === 'version') {
    return {
      command: 'version',
      ok: true,
      exitCode: EXIT.ok,
      summary: `${CLI} ${VERSION}`,
      data: { version: VERSION },
      next: [],
    };
  }
  if (command === undefined || command === 'help' || args.help === true) return help();

  // The skills travel in the binary: installing them needs no project.
  if (command === 'skills') {
    return skills({
      action: rest[0],
      names: rest.slice(1),
      dir: str(args.dir),
      agents: str(args.agents),
      packs: str(args.packs),
      root: str(args.root),
      dryRun: args['dry-run'] === true,
    });
  }
  if (command === 'mcp') {
    let proj: ProjectConfig | undefined;
    try {
      proj = requireProject(str(args.root));
    } catch {
      proj = undefined;
    }
    return mcpCommand(proj);
  }

  // A runner belongs to a machine or a CI job, not to a project.
  if (command === 'runner') {
    for (const flag of ['server', 'token', 'name'] as const)
      if (args[flag] === true) throw new UsageError(`--${flag} needs a value`);
    const allowInsecureHttp = args['allow-insecure-http'] === true;
    if (rest[0] === 'enroll')
      return enroll({
        server: str(args.server),
        token: str(args.token),
        tokenStdin: args['token-stdin'] === true,
        name: str(args.name),
        printEnv: args['print-env'] === true,
        force: args.force === true,
        allowInsecureHttp,
      });
    if (rest[0] === 'status') return runnerStatus({ server: str(args.server), allowInsecureHttp });
    if (rest[0] === 'serve') {
      for (const flag of [
        'harness',
        'model',
        'kinds',
        'max-parallel',
        'sandbox',
        'image',
        'network',
        'repo',
        'harness-file',
        'pass-env',
        'docker-host',
      ] as const)
        if (args[flag] === true) throw new UsageError(`--${flag} needs a value`);
      const harness = str(args.harness);
      if (harness === undefined) throw new UsageError('--harness is required, e.g. --harness claude');
      const maxParallel = str(args['max-parallel']) ?? '1';
      if (!/^\d{1,2}$/.test(maxParallel)) throw new UsageError('--max-parallel must be a number from 1 to 16');
      // Docker is the default and the only trusted mode (docs/agents.md "Sandbox"); a worktree only when asked for by
      // its name, --unsafe-worktree.
      const sandboxFlag = str(args.sandbox) ?? 'docker';
      if (sandboxFlag === 'worktree' && args['unsafe-worktree'] !== true)
        throw new UsageError(
          "--sandbox worktree is refused: the agent and the pull request's code (its tests, app and stack script) would run as this user and could read the runner's key. Use the default --sandbox docker with --image (deploy/runner.Dockerfile), or pass --unsafe-worktree on a throwaway machine with a throwaway key",
        );
      if (sandboxFlag !== 'docker' && sandboxFlag !== 'worktree')
        throw new UsageError('--sandbox must be docker (or worktree, with --unsafe-worktree)');
      if (sandboxFlag === 'docker' && args['unsafe-worktree'] === true && str(args.sandbox) === 'docker')
        throw new UsageError('--sandbox docker and --unsafe-worktree contradict each other');
      const sandbox = args['unsafe-worktree'] === true ? 'unsafe-worktree' : 'docker';
      // SIGINT/SIGTERM: the current job is finished as failed ("runner stopped") and its checkouts removed; a second
      // signal exits at once.
      const stop = new AbortController();
      const onSignal = (signal: NodeJS.Signals) => {
        if (stop.signal.aborted) process.exit(signal === 'SIGINT' ? 130 : 143);
        process.stderr.write(`runner serve: ${signal}: stopping the current job and cleaning up\n`);
        stop.abort();
      };
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
      return serve({
        server: str(args.server),
        allowInsecureHttp,
        kinds: parseKinds(str(args.kinds)),
        harness,
        model: str(args.model),
        maxParallel: Number(maxParallel),
        sandbox,
        image: str(args.image),
        network: str(args.network),
        once: args.once === true,
        repo: str(args.repo),
        harnessFile: str(args['harness-file']),
        passEnv: (str(args['pass-env']) ?? '').split(',').filter(Boolean),
        dockerHost: str(args['docker-host']),
        signal: stop.signal,
        log: live ? (line) => process.stderr.write(`${line}\n`) : undefined,
        // Always on stderr, --json or not: nobody runs --unsafe-worktree without seeing what it gives away.
        warn: (line) => process.stderr.write(`\n${'!'.repeat(100)}\n${line}\n${'!'.repeat(100)}\n\n`),
      });
    }
    // Inside the runner's container only (cli/runner-docker.ts): one re-check on the mounted checkout.
    if (rest[0] === 'check') {
      for (const flag of ['service', 'root', 'out', 'files'] as const)
        if (args[flag] === true) throw new UsageError(`--${flag} needs a value`);
      let checked: Awaited<ReturnType<typeof runnerCheck>>;
      try {
        checked = await runnerCheck({
          kind: rest[1],
          service: str(args.service),
          root: str(args.root),
          out: str(args.out),
          files: str(args.files),
          testEnv: envName,
          runtime: currentRuntime(),
        });
      } catch (error) {
        throw new UsageError((error as Error).message);
      }
      return {
        command: 'runner check',
        ok: checked.ok,
        exitCode: checked.ok ? EXIT.ok : EXIT.failed,
        summary: checked.summary,
        data: checked.result,
        next: [],
      };
    }
    throw new UsageError(`Usage: ${CLI} runner enroll|status|serve|check (see ${CLI} help)`);
  }

  // The SIM agent belongs to a machine with modems, not to a project (docs/otp.md).
  if (command === 'sim-agent') {
    for (const flag of ['config', 'listen', 'poll-ms'] as const)
      if (args[flag] === true) throw new UsageError(`--${flag} needs a value`);
    if (rest[0] === 'check') return simAgentCheck({ config: str(args.config) });
    if (rest[0] === 'serve') {
      // SIGINT/SIGTERM stop the agent cleanly; a second signal exits at once.
      const stop = new AbortController();
      const onSignal = (signal: NodeJS.Signals) => {
        if (stop.signal.aborted) process.exit(signal === 'SIGINT' ? 130 : 143);
        process.stderr.write(`sim-agent: ${signal}: stopping\n`);
        stop.abort();
      };
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
      return simAgentServe({
        config: str(args.config),
        listen: str(args.listen),
        pollMs: str(args['poll-ms']),
        signal: stop.signal,
        log: live ? (line) => process.stderr.write(`${line}\n`) : undefined,
        warn: (line) => process.stderr.write(`${line}\n`),
      });
    }
    throw new UsageError(`Usage: ${CLI} sim-agent serve|check --config <sims.yaml> (see ${CLI} help)`);
  }

  // Pushing judges nothing: it sends evidence already written, whichever vgate wrote it. With --reports (a downloaded
  // CI artifact) it needs no project.
  if (command === 'push') {
    for (const flag of [
      'server',
      'project',
      'stage',
      'kind',
      'service',
      'journey',
      'build-digest',
      'change',
      'reports',
      'cost-usd',
      'cost-input-tokens',
      'cost-output-tokens',
      'cost-agent',
      'job',
      'audience',
    ] as const)
      if (args[flag] === true) throw new UsageError(`--${flag} needs a value`);
    if (args.journey !== undefined && args.service !== undefined)
      throw new UsageError('Pass --service or --journey, not both');
    let pushProject: ProjectConfig | undefined;
    try {
      pushProject = requireProject(str(args.root));
    } catch (error) {
      if (str(args.reports) === undefined) throw error;
    }
    return push(pushProject, {
      server: str(args.server),
      project: str(args.project),
      stage: str(args.stage),
      kind: str(args.kind),
      service: str(args.service),
      journey: str(args.journey),
      buildDigest: str(args['build-digest']),
      change: str(args.change),
      reports: str(args.reports),
      job: str(args.job),
      oidc: args.oidc,
      audience: str(args.audience),
      cost: {
        usd: str(args['cost-usd']),
        inputTokens: str(args['cost-input-tokens']),
        outputTokens: str(args['cost-output-tokens']),
        agent: str(args['cost-agent']),
      },
      dryRun: args['dry-run'] === true,
      allowInsecureHttp: args['allow-insecure-http'] === true,
    });
  }

  // The trust commands read a server and judge nothing of a project: no checkout, no runner key (docs/trust.md).
  if (command === 'audit' || command === 'evidence' || command === 'receipt') {
    for (const flag of [
      'server',
      'out',
      'anchors',
      'tsa',
      'tsa-ca',
      'keys',
      'save',
      'repo',
      'project',
      'location',
    ] as const)
      if (args[flag] === true) throw new UsageError(`--${flag} needs a value`);
    const trust = { server: str(args.server), allowInsecureHttp: args['allow-insecure-http'] === true };
    if (command === 'receipt') {
      if (rest.length !== 1) throw new UsageError(`Usage: ${CLI} receipt <change> [--project <slug>] [--json]`);
      return receipt({ ...trust, change: rest[0], project: str(args.project) });
    }
    if (command === 'evidence') {
      if (rest[0] !== 'verify' || rest.length !== 2)
        throw new UsageError(`Usage: ${CLI} evidence verify <run-id | dir> [--keys <file>] [--replay --repo <dir>]`);
      return evidenceVerify({
        ...trust,
        target: rest[1],
        keys: str(args.keys),
        save: str(args.save),
        replay: args.replay === true,
        repo: str(args.repo),
      });
    }
    if (rest[0] === 'anchor' && rest.length === 1)
      return auditAnchor({
        ...trust,
        out: str(args.out),
        tsa: str(args.tsa),
        tsaCa: str(args['tsa-ca']),
        report: args.report === true,
        location: str(args.location),
      });
    if (rest[0] === 'verify' && rest.length === 1)
      return auditVerify({ ...trust, anchors: str(args.anchors), tsaCa: str(args['tsa-ca']) });
    throw new UsageError(
      `Usage: ${CLI} audit anchor --out <dir> | ${CLI} audit verify --anchors <dir> (see ${CLI} help)`,
    );
  }

  // Releases and promotions are the pipeline's: signed like a push, they need a checkout only for the default commit.
  if (command === 'release' || command === 'promote') {
    for (const flag of [
      'server',
      'project',
      'version',
      'commit',
      'change',
      'release',
      'to',
      'oidc',
      'audience',
      'root',
    ] as const)
      if (args[flag] === true) throw new UsageError(`--${flag} needs a value`);
    const common = {
      server: str(args.server),
      project: str(args.project),
      oidc: str(args.oidc),
      audience: str(args.audience),
      allowInsecureHttp: args['allow-insecure-http'] === true,
    };
    if (command === 'promote') {
      if (rest.length > 0) throw new UsageError(`Usage: ${CLI} promote --release <version> --to <stage> [--check]`);
      return promote({ ...common, release: str(args.release), to: str(args.to), check: args.check === true });
    }
    if (rest[0] !== 'create' || rest.length > 1)
      throw new UsageError(
        `Usage: ${CLI} release create --version <v> --build <service>=sha256:<digest> (see ${CLI} help)`,
      );
    if (args.check === true) throw new UsageError('--check belongs to promote');
    return releaseCreate({
      ...common,
      version: str(args.version),
      builds: repeatedFlag(argv, 'build'),
      commit: str(args.commit),
      change: str(args.change),
      cwd: str(args.root) ?? process.cwd(),
    });
  }

  const runtime = currentRuntime();
  if (command === 'init') {
    if (args.service === true) throw new UsageError('--service needs a name, e.g. --service api');
    if (args.ci === true) throw new UsageError('--ci needs a value: github or gitlab');
    return init(str(args.root) ?? process.cwd(), runtime, {
      service: str(args.service),
      ci: str(args.ci),
      agents: str(args.agents),
      packs: str(args.packs),
      force: args.force === true,
    });
  }

  const project = requireProject(str(args.root));
  const root = project.root;
  if (args.journey === true) throw new UsageError('--journey needs a name, e.g. --journey checkout');
  const serviceFlag = str(args.service);
  const journeyFlag = str(args.journey);
  if (args.journey !== undefined && args.service !== undefined)
    throw new UsageError('Pass --service or --journey, not both');

  if (command === 'services') {
    const services = listServices(root);
    return {
      command: 'services',
      ok: true,
      exitCode: EXIT.ok,
      summary: `${services.length} service${services.length === 1 ? '' : 's'} in ${root}`,
      // servicesDir lets CI list the services of another ref too (a deleted one is still guarded).
      data: { root, servicesDir: project.servicesDirName, services },
      next: [],
      text: services,
    };
  }
  if (command === 'incident') {
    const action = rest[0];
    if (action === 'add') {
      for (const flag of ['title', 'ticket', 'evidence', 'missed-by', 'reason'] as const)
        if (args[flag] === true) throw new UsageError(`--${flag} needs a value`);
      return incidentAdd(project, {
        service: resolveService(root, serviceFlag),
        title: str(args.title),
        ticket: str(args.ticket),
        evidence: str(args.evidence),
        missedBy: str(args['missed-by']),
        reason: str(args.reason),
      });
    }
    if (action === 'report')
      return incidentReport(project, serviceFlag === undefined ? undefined : resolveService(root, serviceFlag));
    throw new UsageError(`Usage: ${CLI} incident add|report (see ${CLI} help)`);
  }
  if (command === 'criteria') {
    if (args.service === true) throw new UsageError('--service needs a value');
    const action = rest[0];
    if (action === 'list') {
      if (args.status === true) throw new UsageError('--status needs a value: draft, accepted or retired');
      return criteriaList(project, {
        service: resolveService(root, serviceFlag),
        status: str(args.status),
      });
    }
    if (action === 'check') {
      return criteriaCheck(project, resolveService(root, serviceFlag));
    }
    if (action === 'report') {
      if (args.format === true) throw new UsageError('--format needs a value: md, json or csv');
      return criteriaReport(project, {
        service: resolveService(root, serviceFlag),
        format: str(args.format),
      });
    }
    if (action === 'import') {
      for (const flag of [
        'from',
        'sheet',
        'story-column',
        'prefix',
        'testrail',
        'project',
        'suite',
        'section',
      ] as const)
        if (args[flag] === true) throw new UsageError(`--${flag} needs a value`);
      return criteriaImport(project, {
        service: resolveService(root, serviceFlag),
        from: str(args.from),
        sheet: str(args.sheet),
        maps: repeatedFlag(argv, 'map'),
        storyColumn: str(args['story-column']),
        prefix: str(args.prefix),
        testrail: str(args.testrail),
        project: str(args.project),
        suite: str(args.suite),
        section: str(args.section),
        dryRun: args['dry-run'] === true,
      });
    }
    throw new UsageError(`Usage: ${CLI} criteria list|check|report|import (see ${CLI} help)`);
  }
  if (command === 'drift') {
    if (args.dependency === true) throw new UsageError("--dependency needs a name from the environment's dependencies");
    if (args.env === undefined)
      throw new UsageError('--env needs the environment whose dependencies declare a sandbox');
    return drift(project, {
      service: serviceFlag === undefined ? undefined : resolveService(root, serviceFlag),
      env: envName,
      dependency: str(args.dependency),
    });
  }
  if (command === 'record') {
    if (args.service === true) throw new UsageError('--service needs a name');
    if (args.dependency === true) throw new UsageError("--dependency needs a name from the environment's dependencies");
    if (args.env === undefined) throw new UsageError('--env needs the environment whose dependency declares a sandbox');
    const dependency = str(args.dependency);
    if (dependency === undefined) throw new UsageError('--dependency is required: name one dependency to record');
    return record(project, {
      service: resolveService(root, serviceFlag),
      env: envName,
      dependency,
    });
  }
  if (command === 'inventory') {
    const svc = loadService(resolveService(root, serviceFlag), envName, root);
    const skeleton = inventorySkeleton(svc);
    const file = join(svc.dir, 'inventory.skeleton.yaml');
    if (args.write === true) writeFileSync(file, skeleton);
    const operations = (skeleton.match(/^ {2}- id: /gm) ?? []).length;
    return {
      command: 'inventory',
      ok: true,
      exitCode: EXIT.ok,
      summary:
        args.write === true
          ? `Skeleton of ${svc.name} (${operations} operations) written to ${file}`
          : `Skeleton of ${svc.name}: ${operations} operations`,
      data: { service: svc.name, operations, file: args.write === true ? file : null, skeleton },
      next: [],
      text: args.write === true ? [] : [skeleton.trimEnd()],
    };
  }
  if (command === 'lint') {
    const files = str(args.files)
      ?.split(',')
      .map((f) => f.trim())
      .filter(Boolean);
    return lintCommand(project, {
      testFixtures: args.test === true,
      updateRatchet: args['update-ratchet'] === true,
      skipNative: args['skip-native'] === true,
      configPath: str(args.config),
      ratchetPath: str(args.ratchet),
      files,
    });
  }
  if (command === 'maturity') {
    const req = str(args.require);
    return maturityCommand(project, req !== undefined ? Number(req) : undefined);
  }
  if (command === 'metrics') {
    const num = (v: string | undefined) => (v !== undefined ? Number(v) : undefined);
    return metricsCommand(project, rest[0], {
      kind: str(args.kind),
      pr: str(args.pr),
      service: serviceFlag,
      reviewMinutes: num(str(args['review-minutes'])),
      tokens: num(str(args.tokens)),
      usd: num(str(args.usd)),
      role: str(args.role),
      days: num(str(args.days)),
      format: str(args.format),
    });
  }
  if (command === 'stop') return stopCommand(project, str(args.reason));
  if (command === 'resume') return resumeCommand(project);
  if (command === 'maintain') return maintainCommand(project, serviceFlag);
  if (command === 'statechart') {
    const maxArrows = str(args['max-arrows']);
    return statechartCommand(project, {
      input: str(args.input),
      output: str(args.output),
      maxArrows: maxArrows !== undefined ? Number(maxArrows) : undefined,
    });
  }
  if (command === 'ship') {
    const rebases = str(args.rebases);
    return shipCommand(project, rest[0], {
      base: str(args.base),
      rebases: rebases !== undefined ? Number(rebases) : undefined,
      stackFile: str(args.stack),
    });
  }
  if (command === 'doctor') {
    // All services when none is named; a named one must exist.
    const service = serviceFlag === undefined ? undefined : resolveService(root, serviceFlag);
    return doctor(project, runtime, {
      service,
      env: envName,
      fix: args.fix === true,
      hardware: args.hardware === true,
    });
  }

  // Every command that judges or runs the project needs the version it is pinned to.
  const pinned = pinMismatch(command, project);
  if (pinned) return pinned;

  // A harness calls this at its own lifecycle points; it judges from evidence already on disk, so it runs unpinned-safe
  // only after the same pin gate every other judging command passes.
  if (command === 'hook') return hook(project, { event: parseHookEvent(str(args.event)), harness: str(args.harness) });
  if (command === 'hooks')
    return hooks(project, rest[0], {
      harness: str(args.harness),
      dryRun: args['dry-run'] === true,
      allowUnverified: args['allow-unverified'] === true,
    });

  if (command === 'verify') {
    if (args.base === true) throw new UsageError('--base needs a git ref, e.g. origin/main');
    const verifiers = str(args.verifiers);
    return verifyCommand(project, {
      base: str(args.base),
      mode: str(args.mode),
      verifiers: verifiers !== undefined ? Number(verifiers) : undefined,
      authorHarness: str(args['author-harness']),
      authorModel: str(args['author-model']),
    });
  }
  if (command === 'eval') return evalCommand(project, str(args.spec));
  if (command === 'formal') return formalCommand(project, args['verify-mutation'] === true, args.resync === true);
  if (command === 'benchmark') {
    const runs = str(args.runs);
    return benchmarkCommand(project, {
      baseline: str(args.baseline),
      candidate: str(args.candidate),
      limiter: str(args.limiter),
      runs: runs !== undefined ? Number(runs) : undefined,
      productionTuned: args['production-tuned'] === true,
    });
  }
  if (command === 'factory') {
    const port = str(args.port);
    return factoryCommand(project, rest[0], {
      host: str(args.host),
      port: port !== undefined ? Number(port) : undefined,
      source: str(args.source),
      payloadFile: str(args.payload),
      sandbox: str(args.sandbox),
    });
  }
  if (command === 'gate') {
    const steps = str(args.steps)
      ?.split(',')
      .map((step) => step.trim())
      .filter(Boolean);
    const memberDigests = repeatedFlag(argv, 'member-digest');
    if (journeyFlag !== undefined) {
      if (args.hardware === true) throw new UsageError('--hardware belongs to a mobile service, not to a journey');
      if (args.steps === true) throw new UsageError(`--steps needs a value: ${JOURNEY_STEPS.join(',')}`);
      return journeyGate(project, runtime, {
        journey: journeyFlag,
        env: envName,
        steps,
        memberDigests,
        live,
      });
    }
    if (memberDigests.length > 0) throw new UsageError('--member-digest belongs to --journey');
    if (args.steps === true) throw new UsageError(`--steps needs a value: ${STEPS.join(',')}`);
    return gate(project, runtime, {
      service: resolveService(root, serviceFlag),
      env: envName,
      steps,
      live,
      hardware: args.hardware === true,
    });
  }
  if (command === 'affected' || command === 'risk' || command === 'decide') {
    if (args.base === true) throw new UsageError('--base needs a git ref, e.g. origin/main');
    if (command === 'affected') return affected(project, str(args.base));
    if (command === 'risk') return risk(project, str(args.base));
    if (args.evidence === true) throw new UsageError('--evidence needs a directory, e.g. reports');
    return decide(project, {
      base: str(args.base),
      evidence: str(args.evidence),
      detailsUrl: str(args['details-url']),
    });
  }
  if (command === 'mutate') {
    if (args.base === true) throw new UsageError('--base needs a git ref, e.g. origin/main');
    const budget = str(args.budget);
    if (args.budget === true || (budget !== undefined && !/^[1-9]\d{0,3}$/.test(budget)))
      throw new UsageError('--budget needs a number of mutants, e.g. --budget 20');
    if (args.timeout === true) throw new UsageError('--timeout needs a duration, e.g. --timeout 10m');
    const timeout = str(args.timeout);
    let timeoutMs: number | undefined;
    try {
      timeoutMs = timeout === undefined ? undefined : durationMs(timeout, '--timeout');
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
    return mutate(project, runtime, {
      service: resolveService(root, serviceFlag),
      base: str(args.base),
      env: envName,
      budget: budget === undefined ? undefined : Number(budget),
      timeoutMs,
      allTests: args['all-tests'] === true,
      live,
    });
  }
  if (command === 'resources') {
    if (args.base === true) throw new UsageError('--base needs a git ref, e.g. origin/main');
    const rounds = str(args.rounds);
    if (args.rounds === true || (rounds !== undefined && !/^\d{1,3}$/.test(rounds)) || Number(rounds ?? 3) < 3)
      throw new UsageError('--rounds needs a number of measured rounds per side, at least 3, e.g. --rounds 5');
    if (args.timeout === true) throw new UsageError('--timeout needs a duration, e.g. --timeout 20m');
    const timeout = str(args.timeout);
    let timeoutMs: number | undefined;
    try {
      timeoutMs = timeout === undefined ? undefined : durationMs(timeout, '--timeout');
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
    const attributionText = str(args.attribution);
    if (args.attribution === true || (attributionText !== undefined && !['test', 'round'].includes(attributionText)))
      throw new UsageError(
        '--attribution needs round (the whole round is counted, the default) or test (one test at a time: names the operation, slower)',
      );
    const attribution = attributionText as 'test' | 'round' | undefined;
    return resources(project, runtime, {
      service: resolveService(root, serviceFlag),
      base: str(args.base),
      env: envName,
      rounds: rounds === undefined ? undefined : Number(rounds),
      timeoutMs,
      attribution,
      profile: args.profile === true,
      live,
    });
  }
  if (command === 'invariants') {
    if (args.only === true)
      throw new UsageError('--only needs invariant ids separated by commas, e.g. LEDGER-BALANCED');
    return invariants(project, {
      service: resolveService(root, serviceFlag),
      env: envName,
      only: parseOnly(str(args.only)),
    });
  }
  if (command === 'load') {
    if (args.scenario === true || str(args.scenario) === '')
      throw new UsageError('--scenario needs scenario names, e.g. --scenario checkout,refund');
    const scenarios = str(args.scenario)
      ?.split(',')
      .map((name) => name.trim());
    if (scenarios?.some((name) => name === '')) throw new UsageError('--scenario: an empty scenario name');
    return load(project, {
      service: resolveService(root, serviceFlag),
      scenarios,
      env: envName,
      live,
    });
  }
  if (command === 'dast')
    return dast(project, runtime, { service: resolveService(root, serviceFlag), env: envName, live });
  if (command === 'migrations') {
    if (args.base === true) throw new UsageError('--base needs a git ref, e.g. origin/main');
    return migrations(project, runtime, {
      service: resolveService(root, serviceFlag),
      base: str(args.base),
      env: envName,
      live,
    });
  }
  if (command === 'smoke')
    return smoke(project, runtime, { service: resolveService(root, serviceFlag), env: envName, live });
  if (command === 'canary') {
    for (const flag of ['for', 'every', 'on-fail'] as const)
      if (args[flag] === true) throw new UsageError(`--${flag} needs a value`);
    return canary(project, runtime, {
      service: resolveService(root, serviceFlag),
      env: envName,
      forMs: str(args.for) === undefined ? 0 : parseDuration(str(args.for) ?? '', '--for'),
      everyMs: parseDuration(str(args.every) ?? '30s', '--every'),
      onFail: str(args['on-fail']),
      smoke: args.smoke === true,
      live,
    });
  }
  if (command === 'compat' || command === 'config-check') {
    if (args.environment === true) throw new UsageError('--environment needs a name from deploy.environments');
    if (args.base === true) throw new UsageError('--base needs a git ref, e.g. origin/main');
    const options = { service: serviceFlag, environment: str(args.environment) };
    return command === 'compat' ? compat(project, options) : configCheck(project, { ...options, base: str(args.base) });
  }
  if (command === 'guard') {
    if (args.base === true) throw new UsageError('--base needs a git ref, e.g. origin/main');
    // Omit --service to run repo-level guardrails/ratchet/quarantine/machinery guard (_repo).
    const service =
      serviceFlag === undefined
        ? undefined
        : /^\w[\w.-]*$/.test(serviceFlag)
          ? serviceFlag
          : resolveService(root, serviceFlag);
    return guard(root, { service, base: str(args.base) });
  }
  if ((STACK_ACTIONS as readonly string[]).includes(command)) {
    if (journeyFlag !== undefined) {
      if (args.hardware === true) throw new UsageError('--hardware belongs to a mobile service, not to a journey');
      if (command === 'up') return journeyUpCommand(project, journeyFlag, { live });
      if (command === 'down') return journeyDownCommand(project, journeyFlag, { live });
      if (command === 'status') return journeyStatusCommand(project, journeyFlag, { live });
      throw new UsageError(
        `reset does not apply to journeys: a sealed journey environment is disposable on every ${CLI} up --journey ${journeyFlag}`,
      );
    }
    return stack(project, runtime, {
      service: resolveService(root, serviceFlag),
      env: envName,
      action: command as StackAction,
      yes: args.yes === true,
      live,
      hardware: args.hardware === true,
    });
  }
  throw new UsageError(`Unknown command "${command}". Commands: ${CATALOGUE.commands.map((c) => c.name).join(', ')}`);
}

const argv = process.argv.slice(2);
const json = argv.includes('--json');
let result: Result;
try {
  result = await run(argv);
} catch (error) {
  const usage = error instanceof UsageError;
  result = {
    command: argv.find((arg) => !arg.startsWith('--')) ?? 'help',
    ok: false,
    exitCode: usage ? EXIT.usage : EXIT.notReady,
    summary: error instanceof Error ? error.message : String(error),
    next: usage ? [`${CLI} help`] : [],
  };
}
if (result.command !== 'mcp') emit(result, json);
// Not process.exit(): a piped stdout must drain before the process ends.
process.exitCode = result.exitCode;
