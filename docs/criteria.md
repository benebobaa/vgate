# Acceptance criteria

People own intent. Agents own execution. Acceptance criteria are where the two meet. A QA lead or product owner writes
what "done" means (Given / When / Then, linked to the ticket). Agents write the tests that prove it. vgate refuses to
call a change clear while an accepted criterion has no passing test, and it never lets an agent quietly rewrite the
intent it is judged against.

This replaces the spreadsheet of test cases, the "UAT report" document full of screenshots, and the email that says
"all cases passed". Every criterion traces to the tests that prove it, to the signed run that ran them and to its
evidence. That trace is visible per release and per stage in the dashboard.

```
criteria/CHECKOUT.yaml        CHECKOUT-AC1  Given a cart of 2 items, When the customer pays, Then an order is created
        │ accepted by the QA lead (a human-approved pull request)
        ▼
tests/checkout.spec.ts        test('[CHECKOUT-AC1] paying a cart creates an order', …)
        │ vgate gate: the test passed
        ▼
reports/coverage/criteria.json  CHECKOUT-AC1: passed (1 test)  ── bound to verdict.json ── pushed, signed
        ▼
dashboard: release 1.4.0 › uat › CHECKOUT-AC1 ✓ passed · run 7f3a… · trace · screenshots
```

## Rules

1. **Criteria live in the repository, next to the tests.** One file per story:
   `<servicesDir>/<service>/criteria/<STORY>.yaml`. They are versioned with the code they describe, so a release's
   criteria are exactly the ones at its commit.
2. **Accepting intent is a human act.** A criterion is `draft` (proposed, possibly by an agent or the importer, not
   enforced) or `accepted` (enforced). Any change to the accepted set needs a person: adding an accepted criterion,
   accepting a draft, changing an accepted criterion's text, removing it, retiring it, or making it manual. The
   guard flags each of these (rule `criteria-changed`, below). An agent may draft criteria, and write and fix tests,
   unattended.
3. **A criterion is proven only by a test that passed in the same run.** A test proves the criterion whose id it
   carries in brackets in its title (`[CHECKOUT-AC1]`), matched by whole id. Skipped, `fixme`, retried-then-failed or
   not-collected tests prove nothing. An accepted, automated criterion with no passing test fails the gate's
   `coverage` step.
4. **The CLI judges, the server aggregates.** The gate computes each criterion's state and writes
   `reports/coverage/criteria.json`. `verdict.json` binds it by SHA-256. `vgate push` sends it inside the signed gate
   bundle. The server stores and shows it, and for a stage that requires it, refuses promotion until every accepted
   criterion of the release is proven at that stage. The server never recomputes a state from test results.
5. **Manual criteria are allowed, and labelled.** A criterion that cannot be automated yet is
   `verifiedBy: manual` with a `reason`. It is proven by a manual run that names it, tested on the release's build, and
   approved by someone other than its uploader. The share of manual criteria is a headline number that should fall.

## Criteria files

```yaml
# regression/orders/criteria/CHECKOUT.yaml
story: CHECKOUT # must equal the file name; ^[A-Z][A-Z0-9]*(-[A-Z0-9]+)*$
title: Customers can pay for their cart
ticket: SHOP-412 # optional: the tracker key
url: https://tracker.example/browse/SHOP-412 # optional: http(s) only
source: # optional; written by the importer, never needed by hand
  kind: testrail # csv | xlsx | testrail
  ref: C1041..C1042 (2) # where the story came from, for people
criteria:
  - id: CHECKOUT-AC1 # <story>-AC<n>, n ≥ 1, unique in the service, never reused
    status: accepted # draft | accepted | retired
    given: a signed-in customer with 2 items in the cart
    when: the customer pays with a valid card
    then: an order is created with status paid and the cart is empty
    priority: high # optional: high | medium | low
    source: C1041 # optional, written by the importer: the case id or row key a re-import matches
  - id: CHECKOUT-AC2
    status: accepted
    verifiedBy: manual # optional: auto (default) | manual
    reason: needs a physical 3-D Secure device until M8 # required with manual
    given: a customer whose card asks for 3-D Secure
    when: the customer approves the challenge on their phone
    then: the order is paid
  - id: CHECKOUT-AC3
    status: draft
    given: …
    when: …
    then: …
```

- Every field is a plain string. `given`, `when` and `then` are required, non-empty, at most 2,000 characters each.
  They may hold Bahasa Indonesia or English.
- `criteria:` lists 1 to 200 criteria. A service holds at most 2,000.
- A retired criterion stays in the file (status `retired`), so its id is never reused. Deleting a criterion that was
  ever accepted is a guard finding, like retiring it.
- Invalid files (unknown fields, a bad id, a duplicate id, `story` not matching the file name, `manual` without
  `reason`) fail the gate's `coverage` step with the file and the problem. They never count as "no criteria".
- A service with no `criteria/` directory has no criteria. Nothing changes for it.

### Tagging tests

A Playwright test names the criteria it proves in its title:

```ts
test('[CHECKOUT-AC1] paying a cart creates an order', async ({ api }) => { … });
test('[CHECKOUT-AC1] [CHECKOUT-AC4] a paid order shows in the history', async ({ page }) => { … });
```

A Maestro flow does the same in its `name:`. UI and mobile services use the same ids. A criterion may be proven by
several tests, and it is `passed` only when at least one of them passed and none failed (a skipped one proves nothing). The id grammar is the same as
the guard's scenario ids, so removing the last test that carries an id is also a `tests-weakened` finding.

## States

The gate gives each criterion of the service one state:

| State      | When                                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------------------- |
| `passed`   | accepted, automated; at least one test carrying its id passed and none failed (skipped ones prove nothing)  |
| `failed`   | accepted, automated; a test carrying its id failed (after retries, the final result)                        |
| `untested` | accepted, automated; no test carrying its id ran to a pass or fail (absent, skipped, `fixme`, filtered out) |
| `manual`   | accepted, `verifiedBy: manual`: the gate does not prove it; a manual run must (below)                       |
| `draft`    | not accepted yet: listed, never enforced. Its tests still run, and their results are recorded               |
| `retired`  | no longer required: listed for history                                                                      |

What the gate enforces (the `coverage` step, the same step that enforces incidents):

- an `untested` criterion fails it: `criterion CHECKOUT-AC1 has no passing test`;
- a `failed` criterion already failed the `test` step, and is itemised again here;
- an invalid criteria file fails it;
- a test carrying an id that no criteria file declares is reported (`UNKNOWN CRITERION [CHECKOUT-AC9]`) and fails
  it. A typo must not leave a criterion silently unproven while the test looks like proof.

The JUnit results are read from the same run: the files the `test` step wrote after this gate run started. A report
left over from an earlier run is never read. A gate run with `--step` that skips `test` cannot prove any criterion,
so every accepted, automated criterion is `untested`.

## The guard: `criteria-changed`

| Change in `criteria/*.yaml` (base vs head)                                                      | Guard       |
| ----------------------------------------------------------------------------------------------- | ----------- |
| A new criterion with status `draft`, a draft's text edited, a draft deleted                     | info        |
| A new file holding only drafts                                                                  | info        |
| A criterion becomes `accepted` (new, or a draft accepted)                                       | needs-human |
| An accepted criterion's `given`, `when`, `then` or `verifiedBy` changes, or it gains a `reason` | needs-human |
| An accepted criterion becomes `draft` or `retired`, or is deleted (or its file is deleted)      | needs-human |
| `story`, `title`, `ticket`, `url` or `priority` changes                                         | info        |
| A file no longer parses or validates                                                            | needs-human |

Text comparison is exact after trimming surrounding whitespace. Only a human can tell whether reworded intent is
weaker, so any rewording needs one. The finding names the criterion and shows the old and the new text.

## Evidence: `criteria.json`

The `coverage` step writes `reports/coverage/criteria.json`:

```json
{
  "schema": "vgate.criteria/1",
  "service": "orders",
  "commit": "c0ffee…",
  "startedAt": "2026-12-06T08:00:00.000Z",
  "summary": { "accepted": 12, "passed": 10, "failed": 0, "untested": 1, "manual": 1, "draft": 3, "retired": 0 },
  "stories": [
    {
      "story": "CHECKOUT",
      "title": "Customers can pay for their cart",
      "ticket": "SHOP-412",
      "url": "https://tracker.example/browse/SHOP-412",
      "file": "regression/orders/criteria/CHECKOUT.yaml",
      "criteria": [
        {
          "id": "CHECKOUT-AC1",
          "status": "accepted",
          "verifiedBy": "auto",
          "given": "…",
          "when": "…",
          "then": "…",
          "priority": "high",
          "state": "passed",
          "tests": [
            {
              "title": "[CHECKOUT-AC1] paying a cart creates an order",
              "file": "tests/checkout.spec.ts",
              "outcome": "passed"
            }
          ]
        }
      ]
    }
  ],
  "unknown": [{ "id": "CHECKOUT-AC9", "test": "[CHECKOUT-AC9] …" }]
}
```

`verdict.json` gains `criteria: { "sha256": "<of criteria.json>", "summary": { … } }` when the service has criteria.
`vgate push` attaches `criteria.json` as a second document of the gate bundle (schema `vgate.criteria/1`) only when
its SHA-256 equals the one recorded in `verdict.json`. A missing, stale or mismatched `criteria.json` fails the push
and is never sent without its binding. The server rejects a gate bundle when:

- its `criteria.json` does not hash to what its `verdict.json` records;
- the two summaries differ;
- the `criteria.json`'s `service` or `commit` differs from the manifest's;
- it carries a `vgate.criteria/1` document in any bundle kind other than `gate`.

All of these are 422.

## Commands

All commands take `--json`, follow the exit codes 0 ok, 1 failed, 2 usage, 3 not ready, return a `next` list, and
never prompt.

```
vgate criteria list   --service <svc> [--status draft|accepted|retired] [--json]
vgate criteria check  --service <svc> [--json]
vgate criteria report --service <svc> [--format md|json|csv] [--json]
vgate criteria import --service <svc> --from <file.csv|file.xlsx> [--sheet <name>] [--map <field>=<column>]...
                      [--story-column <column>] [--prefix <STORY>] [--dry-run] [--json]
vgate criteria import --service <svc> --testrail <https://team.testrail.example> --project <id> [--suite <id>]
                      [--section <id>] [--dry-run] [--json]
```

- `list` shows the criteria and their status, plus the state from the last gate run when its `criteria.json` is
  there.
- `check` validates the files. It exits 1 on any problem and never runs tests.
- `report` renders the last gate run's `criteria.json` as a table (Markdown for a pull request comment, CSV for
  people who still want a spreadsheet). It exits 3 when there is no run to report.

### Importing existing test cases

Most teams that test by hand already have their cases in a spreadsheet or in TestRail. `import` turns them into draft
criteria. A person then reviews and accepts them in a pull request, and an agent writes the tests (the
`vgate-criteria` skill).

- **CSV** (UTF-8, with or without a BOM). The delimiter is detected: `,`, `;` (Excel in the Indonesian locale) or
  tab. Quoted fields may span lines (RFC 4180).
- **XLSX**: the first sheet, or `--sheet`. Shared strings, inline strings and numbers are read; formulas are read as
  their cached values. It is read without any new dependency, and it never runs macros.
- **Google Sheets**: export as CSV or XLSX first. vgate never asks for Google credentials.
- **TestRail** (API v2): `get_cases` for the project, suite and section, every page. It reads `title`,
  `custom_preconds` as given, `custom_steps` or `custom_steps_separated[].content` as when,
  `custom_expected` or `custom_steps_separated[].expected` as then, `refs` as ticket, `priority_id` and the section
  name as the story. Credentials come from `TESTRAIL_USER` and `TESTRAIL_API_KEY`, never from flags. They are never
  written into the criteria, the output or the logs. The URL must be `https` unless it is loopback.

Columns are found by header, case- and accent-insensitive, in English and Bahasa Indonesia:

| Field      | Headers recognised                                                                            |
| ---------- | --------------------------------------------------------------------------------------------- |
| `ref`      | ID, Case ID, Test Case ID, No, Kode, ID Kasus                                                 |
| `story`    | Story, Feature, Module, Section, Epic, Fitur, Modul, Bagian                                   |
| `title`    | Title, Test Case, Scenario, Name, Judul, Skenario, Nama Kasus Uji                             |
| `given`    | Given, Precondition, Preconditions, Prasyarat, Kondisi Awal                                   |
| `when`     | When, Steps, Test Steps, Action, Langkah, Langkah Pengujian, Aksi                             |
| `then`     | Then, Expected, Expected Result, Hasil yang Diharapkan, Hasil Diharapkan, Ekspektasi          |
| `ticket`   | Ticket, Refs, Jira, Issue, Requirement, Tiket                                                 |
| `priority` | Priority, Prioritas (mapped from high, medium, low, tinggi, sedang, rendah, P1 to P3, 1 to 3) |

`--map then="Hasil Akhir"` names a column explicitly. A row with no `when` and no `then` is skipped and listed. The
story is taken from the story column, then the ticket key, and otherwise from `--prefix` (default: the service name
in capitals). It is normalised to the story id grammar.

The import is idempotent and never weakens anything:

- it writes drafts only;
- a row whose case id or row key matches an existing criterion's `source` updates that criterion only while it is
  still a draft;
- it never edits an accepted or retired criterion, and lists the differences instead;
- new criteria get the next free `AC<n>` of their story;
- `--dry-run` writes nothing and prints what would change.

Its output lists the files written, the criteria created, updated and skipped, with the reason for each skip. Under
`--json` that list is machine-readable.

## The platform

### Storage

On completion of a gate bundle that carries `criteria.json`, the server stores one row per criterion in
`run_criteria`: run, service, story, criterion id, status, verifiedBy, given/when/then, ticket, url, priority, state
and tests (JSON). The stored document stays the source of truth, and the rows are for queries. A manual bundle may
name the criteria it evidences in its manifest (`criteria: ["CHECKOUT-AC2"]`). These are kept in
`run_manual_criteria`. Only `kind: manual` bundles may carry `criteria` (422 otherwise). Each id must match the id
grammar.

### What the dashboard shows

- **Criteria** (per project): each service's stories and criteria from the newest completed gate run on a branch
  (default `main`, chosen in the page). It shows the state, the tests with links to the run, the evidence and the
  ticket. Filters cover state, status, story and a text search. Headline numbers: accepted criteria, proven
  automatically, manual share, untested.
- **Release › Acceptance criteria**, per stage: for each service of the release, the criteria from the newest
  completed gate run of the release commit on that service's release digest at that stage, plus the approved manual runs that evidence
  each manual criterion. It has a print view in Bahasa Indonesia or English, for the stakeholder who wants "the UAT
  report", with links to the evidence, and a CSV export. This is the document nobody has to assemble by hand.
- **Manual upload**: the uploader can tick the manual criteria the run evidences.

### Stage policy: `requireCriteria`

A stage may set `requireCriteria: true` (default `false`). Then a release may leave that stage (enter the next) only
when, for every service of the release:

- the newest completed gate run of the release commit at that stage on the service's release digest carries
  `criteria.json`, and every accepted criterion in it is `passed` or `manual`. A gate run of another commit (a branch
  built to the same image) never counts, even on the same digest;
- every `manual` criterion is evidenced by a completed manual run with outcome `passed` at that stage, on that
  digest, for that service, naming it. Its latest approval must be `approve`, by someone other than its uploader, with no current rejection.

The promotion refusal names each missing criterion: `orders CHECKOUT-AC2 (manual) has no approved manual evidence at
uat`. The rule is pure aggregation of signed CLI evidence and human approvals. It lives next to the shared decision
rule (`apps/server/src/decisions.ts`) and has the same "missing evidence never passes" stance: no gate run of the
release commit, no `criteria.json`, or a gate run without a digest means "waiting", never "eligible"
(`orders has no gate run of the release commit on sha256:… at uat`). A stage that requires criteria and could not be
evaluated is never met (`acceptance criteria at uat were not evaluated`).

### API

- `GET /projects/{slug}/criteria?branch=&service=`: the Criteria page.
- `GET /projects/{slug}/releases/{version}/criteria?stage=`: the release view. Without `stage`, every stage the
  release has reached.
- `StageInput` and `Stage` gain `requireCriteria`. `BundleManifest` gains `criteria` (manual only).
- The release status reasons include criteria reasons when the policy is on.

Read tokens may call both GETs. The contract is `apps/server/openapi.yaml` (tag `criteria`).

## Agents

The skill `vgate-criteria` (in `skills/`, projected like the others) tells an agent how to:

- draft criteria from a ticket or an import as `draft`;
- write one or more tests per accepted criterion, titled with its id, whose expectations come from the criterion's
  Then and the spec, never from what the code returns;
- run the gate until `criteria.json` shows no `untested`;
- never edit an accepted criterion's text, never retire one to get a gate green, and never mark one manual. Those are
  the QA lead's calls, and the guard makes sure they see them.

## Limits

- The gate proves that a test carrying the id passed. It cannot prove that the test checks what the Then says. The
  review of tests (and the independent agent verifier, `docs/agents.md`) is where that is judged.
- Criteria are per service. A criterion that spans services waits for M5 journeys. Until then, put it on the service
  whose behaviour the customer sees, and test the others' side through their contracts.
- Excel files with only uncached formulas, password-protected files and the old `.xls` format are not read: export to
  CSV.
