---
name: vgate-verify
description: Drive and verify the live application via vgate and its Feature Map with mandatory evidence and explicit skip-logging. Regenerate from vgate.yaml + features/ so the skill never drifts from the runner.
pack: core
---

# vgate-verify

Prove changed behavior against the live application. Compilation and unit tests never substitute for runtime proof.

## Execution Protocol

1. **Copy every step into your task list** before starting so no verification step is silently dropped.
2. **Doctor & Launch**: Run `vgate doctor --fix --json` and `vgate up --service <svc> --json`. Confirm the app is genuinely ready from a clean data directory (not merely listening on a port).
3. **Drive Real User Paths**: Follow `<servicesDir>/<svc>/features/` recipes using stable selectors (`data-testid`, ARIA labels, routes, CLI flags) and run `vgate gate --service <svc> --json`.
4. **Evidence**: Collect `reports/verdict.json`, traces, screenshots/videos, and side-effect checks (DB rows, files, events). Verify dry-run modes never hit external networks.
5. **Resource Budgets**: When the change touches a service's source, run `vgate resources --service <svc> --base <merge base> --json`. It runs the service's tests against your code and the merge base's side by side and writes `reports/resources.json`. A `breach` is a leak (file descriptors, connections, threads or memory that grow every round) or a ceiling your change crossed: fix the code using the numbers in the report (close what it opens, bound what it caches). Never loosen or remove `budgets:` in `service.yaml` to get a pass; that needs a person. `regressed` (slower or hungrier than the base) and `inconclusive` go to a person: report them with the numbers, do not hide them.
6. **Cleanup**: Run `vgate down --service <svc>` (never kill by generic process name) and verify evidence artifacts survived teardown in `reports/`.
7. **Skip-Logging Discipline**: If any verification step is skipped, record the exact step name, reason, and risk in your final summary. Silent skips are forbidden.

## Claim discipline

Run the gate before you claim the work is done; a green summary without `reports/verdict.json` for this tree is not evidence.
Where `vgate hooks` is installed, vgate answers the harness's own `pre-commit` and `stop` events and refuses to let you finish without it.
When the change touches a service's source, a current `reports/resources.json` belongs to the evidence too: with `policy.resources: required` the pull request is blocked without it.
