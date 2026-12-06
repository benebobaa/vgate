---
name: vgate-criteria
description: Acceptance criteria workflow — draft criteria from tickets or spreadsheets/TestRail, write tests proving every accepted criterion from its Then and spec, and run vgate gate until zero accepted criteria are untested without altering human-accepted intent.
pack: core
---

# vgate-criteria

People own intent; agents own execution. Acceptance criteria live in `<servicesDir>/<service>/criteria/<STORY>.yaml` and bind tests to signed gate evidence.

## Workflow

1. **Draft Criteria (Never Self-Accept)**:
   - From a ticket or spec, create or append criteria with `status: draft` (`given`, `when`, `then`, optional `priority`).
   - From existing spreadsheets or TestRail, run `vgate criteria import --service <svc> --from <cases.csv|cases.xlsx> --dry-run --json` (or `--testrail <https://...> --project <id>` with `TESTRAIL_USER` / `TESTRAIL_API_KEY` in the environment), inspect the diff, then run without `--dry-run`.
   - Validate files with `vgate criteria check --service <svc> --json`. Leave acceptance to a human reviewer in a pull request.
2. **Prove Accepted Criteria with Tests**:
   - Inspect current criteria with `vgate criteria list --service <svc> --status accepted --json`.
   - For each accepted, automated criterion, write one or more tests carrying its exact bracketed id in the title:
     ```ts
     test('[CHECKOUT-AC1] paying a cart creates an order', async ({ api }) => {
       // Assert the criterion's Then from the spec, never from what the code happens to return.
     });
     ```
   - Never leave a test skipped or `fixme`, and never reuse or invent an undeclared `[STORY-ACn]` tag — both fail the gate's `coverage` step.
3. **Run the Gate Until Proven**:
   - Run `vgate gate --service <svc> --json` and verify `reports/coverage/criteria.json` reports zero `untested`, zero `failed`, and zero `unknown` tags.
   - Render a PR summary or CSV export with `vgate criteria report --service <svc> --format md|csv --json`.

## Hard Rules (Enforced by `vgate guard`)

- **Never accept a draft yourself** (`draft` → `accepted` is a human decision).
- **Never edit an accepted criterion's `given`, `when`, or `then` text** to make a test pass.
- **Never retire or delete an accepted criterion** to get a gate green.
- **Never switch an accepted criterion to `verifiedBy: manual`** on your own.

If an accepted criterion is ambiguous, contradictory, or genuinely cannot be automated, stop and report the exact id and blocker to the QA lead or product owner.
