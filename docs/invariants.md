# Data invariants

A money service breaks in ways no single API test sees. A transfer that debits without crediting. A settlement batch
that books a fee twice. A reversal that leaves a hold. Each call can answer correctly, and the data is still wrong.

An **invariant** is a rule about the service's own data, written as a SQL query that returns the rows **violating** the
rule. No row means it holds. `vgate` runs them after the gate's tests, and nightly against production.

```bash
vgate invariants --service <name> [--env <environment>] [--only ID,...] [--json]
```

## Declaring them

`services/<service>/invariants.yaml`:

```yaml
invariants:
  - id: LEDGER-BALANCED # ^[A-Z][A-Z0-9-]{2,63}$, unique in the file
    dependency: postgres # the database the query runs against (see below)
    description: every charge's debits equal its credits
    query: |
      SELECT charge_id,
             SUM(CASE WHEN side = 'debit' THEN amount ELSE 0 END) AS debits,
             SUM(CASE WHEN side = 'credit' THEN amount ELSE 0 END) AS credits
      FROM ledger_entries
      GROUP BY charge_id
      HAVING SUM(CASE WHEN side = 'debit' THEN amount ELSE 0 END) <> SUM(CASE WHEN side = 'credit' THEN amount ELSE 0 END)
    timeoutMs: 10000 # optional: default 10000, from 100 to 120000
```

- Unknown fields are refused anywhere. A misspelt `timeoutMs` never falls back to a default.
- A file with no invariant is refused too. Delete the file to declare none: an empty list would read as a check that
  holds.
- At most **50 invariants** per file. A file with more is refused.
- The query is **one read-only statement**: a `SELECT` or a `WITH`, no writing keyword, no second statement (one
  trailing `;` is fine). Anything else is refused when the file loads, by the checks in "What enforces what" below.
  Name the output columns, and name each one once (MySQL refuses duplicates in a subquery).
- Write the rule so it holds at **every committed state**, not only when the system is quiet. Other work runs in
  parallel; that is the point of the check.
- `dependency` names a database of the service:
  - `db`, or the one `postgres` dependency its `environment:` declares: `environments.<env>.db`;
  - a `mysql` dependency listed under `environments.<env>.dependencies` (the same entry the tests use);
  - more kinds (MariaDB, SQL Server, Oracle, ClickHouse) join when their helpers land: one adapter per kind in
    `framework/invariants/adapters.ts`.

## What enforces what

An invariant's query is code that runs against your data. Three layers stand between a query and a change, and each one
is named here for what it does and does not do.

**1. The load-time check (early, not a guarantee).** `framework/invariants/sql.ts` reads the query as tokens and refuses,
when the file loads (and in the guard), a query that is not one plain `SELECT` or `WITH`. It does not know which
database the query will meet, so the query must be clean under **both** PostgreSQL's and MySQL's rules for strings and
comments: PostgreSQL has no backslash escape in `'...'` (but has it in `E'...'`, has `$tag$...$tag$` strings, nested
`/* */` comments, and `#` as an operator); MySQL has backslash escapes, `#` and `-- ` comments, and `/*! */` comments that
run. A `;` that either reading sees between statements, a string one reading leaves open, or a `/*!` comment is refused.
That is stricter than either server on purpose: write `''` for a quote, and avoid `#`, backslashes and dollar quotes.
It also refuses, on the tokens and outside strings and comments, in any case:

- calls to functions that lock, wait, signal other sessions, change the session's limits or read the server's files:
  `pg_terminate_backend`, `pg_cancel_backend`, every `pg_advisory_*` and `pg_try_advisory_*`, `pg_sleep*`, `pg_read_file`
  and the other `pg_read_*`, `pg_ls_*`, `pg_stat_file`, `lo_*`, `dblink*`, `set_config`, `pg_notify`; and `GET_LOCK`,
  `RELEASE_LOCK`, `SLEEP`, `BENCHMARK`, `LOAD_FILE`;
- a `FOR UPDATE`, `FOR NO KEY UPDATE`, `FOR SHARE`, `FOR KEY SHARE` or `LOCK IN SHARE MODE` clause (it would lock the rows
  it reads), and `INTO`;
- the write guard's own rule: a writing keyword, or anything but one `SELECT` or `WITH` statement.

This layer is a lexer, not a SQL parser, so treat it as a seatbelt. The two layers below do not depend on it.

**2. What the database enforces.** Each invariant runs on its **own connection**, never the application's, closed after
the call. Then the server itself:

| Where      | Enforced by the database                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL | `BEGIN READ ONLY` and `default_transaction_read_only`: a write fails. The statement is sent over the **extended protocol**, so the server answers "cannot insert multiple commands into a prepared statement" to a second command (`COMMIT; BEGIN READ WRITE; ...`) whatever the text says. `SET LOCAL`: `statement_timeout` (the invariant's `timeoutMs`), `lock_timeout = 1s`, `idle_in_transaction_session_timeout`, `standard_conforming_strings = on`, and `search_path` when the environment names a schema. Always `ROLLBACK`. |
| MySQL      | `START TRANSACTION READ ONLY`, one statement per query (`multipleStatements` and `flags` in the URL are dropped, so a second statement is refused by the driver), `max_execution_time`, `innodb_lock_wait_timeout = 1` and `lock_wait_timeout = 1`. Always `ROLLBACK`.                                                                                                                                                                                                                                                                |

A read-only transaction stops writes. It does **not** stop a query from taking an advisory lock, sleeping, signalling
another session or reading a file the server can read: that is what layer 1's refusals and layer 3 are for.

**3. What you grant.** The strongest limit is the database user. Give it `SELECT` on the tables the invariants read
and nothing else: no `pg_signal_backend`, no `pg_read_server_files`, no write, no `EXECUTE` on functions you do not
need. Against production, point it at a **read replica** when you have one, so that a slow query or a lock wait cannot
reach the primary. A user that can only read is the guarantee; the first two layers are what stands between a query and
a mistake in the meantime.

Also, in every environment:

- **A time budget.** `timeoutMs` bounds one query (the server cancels it); the whole run has a budget of **10
  minutes**, and an invariant it does not reach is `inconclusive`, never skipped.
- **At most 20 violating rows**, plus one fetched to know there were more: the query is wrapped as
  `SELECT * FROM (<query>) LIMIT 21`. A report says `20+ rows` then.
- **Values as text.** A big integer, a decimal and a timestamp come back as the server writes them, never through a
  JavaScript number or a date shifted into the runner's time zone.
- **`environments.<env>.db.schema` is the `search_path`** of the invariants' connection (PostgreSQL), as it is for the
  tests' own database access: the same table name in `public` and in the schema reads the schema's. A connection URL
  that carries `options`, `search_path` or `currentSchema` (or `PGOPTIONS`, `initCommand`) is refused for an invariant,
  since it would override the adapter's own settings: set `db.schema` instead.

### What a report may show

Where a run is against **sealed** data (a disposable environment of the service's own `environment:`, built from an
image: what `vgate gate` runs against and `vgate invariants` runs against after `vgate up`), the report carries the
violating rows as a **masked sample**: every value goes through the card-number and credential masking `vgate record`
uses (a card number becomes `411111******1111`), a column named like a password, token, key or card number is shown as
`<redacted>`, long values are cut, and an inconclusive invariant keeps the database's error line (its first line, without
a password or a credential shape).

Against anything else (staging, production, any environment that is not a sealed disposable one) the data is not
vgate's own, and a database message can quote it (a failed cast names the value, a constraint names the row). So a
**shared** run reports, per invariant, only:

- its state, the violation count (`20+` when cut), and the invariant's id and description;
- for an error, the SQLSTATE and its condition name (`SQLSTATE 22P02 (invalid_text_representation)`), MySQL's error code,
  a network error's code, or `timed out`;
- **never** a row, a value, or the database's message text. The query does not even fetch values: it counts the rows
  in the database.

The report, the Markdown, the JUnit message and the command's own output all follow the same rule.

| State          | Meaning                                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| `holds`        | the query returned no row                                                                                         |
| `violated`     | it returned at least one                                                                                          |
| `inconclusive` | it could not tell: the query failed, timed out, the database was unreachable, the dependency is unknown or not up |

An error or a timeout is never a pass.

## In the gate

For a service with an `invariants.yaml`, `vgate gate` evaluates every invariant after the Playwright run of the `test`
step, while the sealed environment is still up. Each one is a JUnit test case `[INV] <ID> <description>` in a suite
`invariants` (`reports/junit/invariants.xml`). So:

- the `test` step fails when one is violated or inconclusive;
- the failure message names the id, the number of violating rows (`20+` when cut) and, in a sealed run, the masked rows:
  `LEDGER-BALANCED violated: 1 row violate it: {"charge_id":"ch_42","debits":"99000","credits":"98999"}`;
- everything that reads the gate's JUnit sees them like any test. In `verdict.tests.failures` a failed invariant has the id
  `INV:<ID>` (`INV:LEDGER-BALANCED`), so a script finds the failure by its id;
- a file that does not parse, or an evaluation that crashes, is one failing case `[INV] INVARIANTS-FILE ...`, never
  silence. `global-setup` also stops the run early for a file that does not load or a `dependency` the service does
  not have;
- a service with no `invariants.yaml`: nothing happens.

Known failures cannot tolerate an invariant: the registry matches Playwright's own annotations, which these cases
never carry.

### Checking mid-run: the `invariants` fixture

A test that wants to check right after a batch job builds its `test` from `createInvariantsTest<paths>()`
(`@vgate/framework/invariants/fixtures.ts`, or Playwright's `mergeTests` with another):

```ts
test('[JOB-SETTLE-200] settling leaves the ledger balanced', async ({ api, invariants }) => {
  await api.as('operator').post('/jobs/settle', { body: { valueDate: '2026-12-07' } });
  await invariants.expectHold(); // all of them
  await invariants.expectHold(['LEDGER-BALANCED']); // or some
});
```

`expectHold` sees the whole database as committed at that moment, **including the in-flight data of the other
workers** that run in parallel. A rule that is only true when nothing else runs is not an invariant: write it as a
test. `expectHold` never passes on nothing: no `invariants.yaml`, an empty id list, an unknown id, an error, a timeout
or an unreachable database all fail the test.

## `vgate invariants`

It evaluates the invariants against an environment's databases **as the tests reach them**:
`environments.<env>.db` and `environments.<env>.dependencies`. It starts nothing.

- A **sealed** environment must be up (`vgate up`): exit 3 otherwise, and no report is left behind.
- A **shared** environment (staging, production) is allowed. The transaction is read-only on the server, but that does
  not stop everything a query can do (see "What enforces what"), and what it reads is real data: the report carries
  counts and codes, never values. Give its `db` (or the `mysql` dependency) the URL of a database user that has `SELECT`
  rights only, on a read replica when you have one.

  ```yaml
  environments:
    production:
      disposable: false
      baseUrl: https://ledger.example.com
      db: { url: '${LEDGER_RO_DATABASE_URL}' } # a read-only user
  ```

- `--only A,B` runs some invariants. A partial run is **never a pass**: it is `needs-review`.

It writes `reports/invariants.json` (`vgate.invariants/1`, the shape every quality check shares, in
`packages/schema/checks.ts`) and `reports/invariants.md`. The report is bound to the commit and the uncommitted state
like a gate verdict, and signed when a signing key is configured. `details.invariants` lists, per invariant:
`id`, `dependency`, `description`, `state`, `violations`, `truncated`, the masked `sample` (empty for a shared
environment), `durationMs` and, for an inconclusive one, `error`.

| Verdict          | When                                                           | Finding                      | Exit |
| ---------------- | -------------------------------------------------------------- | ---------------------------- | ---- |
| `pass`           | every declared invariant was evaluated and holds               |                              | 0    |
| `not-applicable` | the service declares no invariants                             |                              | 0    |
| `breach`         | at least one is violated                                       | `block`, one per violation   | 1    |
| `inconclusive`   | one could not be evaluated, or `invariants.yaml` does not load | `approve`, one per invariant | 1    |
| `needs-review`   | all that ran hold, but only some ran (`--only`)                |                              | 1    |
|                  | not ready: the sealed environment is not up                    |                              | 3    |

### Nightly against production

```yaml
# .github/workflows/invariants.yml
name: invariants
on:
  schedule:
    - cron: '17 2 * * *'
  workflow_dispatch:
jobs:
  invariants:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - name: Install vgate
        run: |
          curl -fsSL https://vgate.benelabs.tech/install.sh | VGATE_INSTALL_DIR="$HOME/.local/bin" sh
          echo "$HOME/.local/bin" >>"$GITHUB_PATH"
      - name: Check production's data
        env:
          LEDGER_RO_DATABASE_URL: ${{ secrets.LEDGER_RO_DATABASE_URL }} # a read-only user
        run: vgate invariants --service ledger --env production
      - name: Push the evidence
        if: always()
        env:
          VGATE_SERVER: ${{ secrets.VGATE_SERVER }}
          VGATE_PROJECT_SLUG: ${{ secrets.VGATE_PROJECT_SLUG }}
          VGATE_RUNNER_KEY_ID: ${{ secrets.VGATE_RUNNER_KEY_ID }}
          VGATE_RUNNER_KEY: ${{ secrets.VGATE_RUNNER_KEY }}
        run: vgate push --stage production
```

The job runs `vgate`, not the repository's code, with a read-only database user, so one job may hold both the database
URL and the push key. The runner needs a network path to the database. A red job means the data is wrong now, or the
check could not tell: both need a person.

## Judged by `vgate decide`

`vgate decide` takes a `breach` as `blocked` and `inconclusive` or `needs-review` as `needs-approval`, like the other
quality checks (`packages/schema/checks.ts`). In the gate itself the same invariants already failed the `test` step.

## The guard: `invariants-changed`

A change cannot make the data checks easier to pass, or point them at shared data, without a person
([guard.md](guard.md)). The rule reads `invariants.yaml` and the parts of `service.yaml` that decide where each
`dependency` points:

| Change                                                                                                                                                                                                                 | Decision      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| an invariant is removed, or `invariants.yaml` is deleted (it removes them all)                                                                                                                                         | needs a human |
| an existing invariant's `dependency`, `query` or `timeoutMs` changes                                                                                                                                                   | needs a human |
| `invariants.yaml` no longer parses or validates (including a query the load-time check refuses, or more than 50 invariants)                                                                                            | needs a human |
| an invariant is **added** (or a new file) whose `dependency` resolves in any non-disposable environment of the service: it would run against shared data, and nobody has reviewed the query                            | needs a human |
| what a `dependency` resolves to changes in any environment: `environments.<env>.db` (url, schema), the `dependencies` entry, the declared dependency (kind, options), or the app's variable that maps to that database | needs a human |
| an invariant is added, or a new file, in a service whose environments are all disposable; a `description` edit                                                                                                         | automatic     |

If `service.yaml` does not parse, an added invariant needs a human too: shared data cannot be ruled out.

## Limits

- **A rule that matches no data passes.** The query cannot tell "no violation" from "no row to violate": a table the
  tests never fill holds vacuously. Write the invariant over data the gate's tests do create, and read a new one's
  first run against production.
- **Only what the tests created.** In the gate, an invariant sees the data of this run's sealed database. Production
  has the real data; that is what the nightly run is for.
- **A query that fails every time is `inconclusive`, not skipped.** Fix the query or delete it (the guard asks a person).
- **The load-time check is a lexer.** It is strict on purpose (both dialects' readings), so it refuses a few harmless
  queries (a backslash or a quote inside a `$$` string, a `#` comment with an apostrophe in it): rewrite them. It does
  not parse SQL, and it is not the guarantee: the database user is.
- **MariaDB** is not supported yet; MySQL's timeout is `max_execution_time`, which MariaDB names differently.
- A violating row in a **sealed** report is masked and cut. It still shows the shape of your data: restrict who reads the
  reports.
