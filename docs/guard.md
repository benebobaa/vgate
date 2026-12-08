# The expectation guard (`vgate guard`)

The gate checks the code against the expectations. The guard checks the expectations themselves. It compares a base
git ref with the working tree and decides one of two things:

- **`auto`**: nothing the gate verifies was weakened, so a green gate is enough to merge.
- **`needs-human`**: the change weakens what the gate verifies, so a human must approve it.

This is how "code and tests merge on a green gate; only weakened expectations need a human" is enforced instead of
remembered. An agent may write the code, the tests and the plan in one merge request. It cannot also make the gate
easier to pass without a person seeing it.

```bash
vgate guard --service <svc> --base <git ref> [--json]
```

The guard reads base files with `git show <ref>:<path>` and head files from the working tree, untracked files
included. The project may sit below the git top level. The result is written to `reports/guard.json`
(`schema: vgate.guard/1`):

```json
{
  "schema": "vgate.guard/1",
  "service": "example",
  "base": "main",
  "decision": "needs-human",
  "findings": [
    { "rule": "plan-weakened", "file": "services/example/inventory.yaml", "detail": "scenario HLT-200 removed" }
  ],
  "info": []
}
```

`findings` are the weakenings. `info` lists the changes the guard judged additive, such as a new operation, scenario,
optional field or test, so a reader can see that the guard looked at them.

| Exit code | Meaning                                                                        |
| --------- | ------------------------------------------------------------------------------ |
| 0         | `auto`                                                                         |
| 1         | `needs-human`; `next` names each file a human must review and the rules it hit |
| 2         | Wrong call: no `--base`, a base ref git does not know, or a service in neither |
| 3         | Not a git repository                                                           |

## What it checks

| Rule                        | File                                                                                                                                                                                     | Needs a human when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contract-breaking`         | `services/<svc>/openapi.yaml` (or `spec` in service.yaml)                                                                                                                                | An operation is removed; a documented (operation, status, code) is removed, using the same loader as the coverage gate; a response property is removed or changes type (after `$ref`, `allOf`/`oneOf`/`anyOf` and array items are resolved); a request property, request body or parameter becomes required; the contract is deleted or no longer loads                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `plan-weakened`             | `services/<svc>/inventory.yaml`                                                                                                                                                          | A scenario id is removed (per operation or in a cross-cutting section such as `auth`); a new `excluded` entry appears; the plan is deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `config-loosened`           | `services/<svc>/service.yaml`                                                                                                                                                            | `coverage.exclude` gains an entry; `rules.strictResponseProperties` is turned off; `rules.optionalPropertiesNullable` is turned on; `rules.datetimeOffset` or `rules.envelope` is removed; a header rule is removed or changed; `schemathesis.excludeChecks` gains an entry; `schemathesis.maxExamples` is lowered (a removed value counts as the default 25); `schemathesis.users` loses an identity or narrows from every user to a list; `schemathesis.readOnlyPaths` or `readOnlyMethods` changes; `rules.streaming` changes or is removed; for a UI service ([frontend.md](frontend.md)): `ui:` removed, `ui.a11y.minImpact` lowered, an axe rule added to `ui.a11y.disable`, an origin added to `ui.allowedOrigins`, a viewport removed, a budget in `ui.budgets` removed or raised |
| `known-failure-added`       | `services/<svc>/known-failures.yaml`                                                                                                                                                     | An entry is added (keyed by `id` and `match`), or its `expires` moves later. Removing an entry is info                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `incident-dropped`          | `services/<svc>/incidents/INC-<n>.yaml`                                                                                                                                                  | An incident is deleted, its `scenario` changes, or it is newly marked `missedBy: not-testable` (which exempts it from the coverage gate). A new incident is info ([learning-loop.md](learning-loop.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `criteria-changed`          | `services/<svc>/criteria/*.yaml`                                                                                                                                                         | A criterion becomes `accepted` (new, or a draft accepted); an accepted criterion's `given`, `when`, `then`, `verifiedBy` or `reason` changes, or it gains a `reason`; an accepted criterion becomes `draft` or `retired`, or is deleted (or its file is deleted); a retired criterion is deleted; or a file no longer parses or validates. Draft-only changes and `story`, `title`, `ticket`, `url` or `priority` edits are info ([criteria.md](criteria.md))                                                                                                                                                                                                                                                                                                                             |
| `journey-changed`           | `services/<journey>/journey.yaml` and an external member's `spec:` file                                                                                                                  | Any change to `members`, `wiring` or `shared` (compared by parsed values, not text), a deleted `journey.yaml`, a head file that fails to parse, an edited external member contract (loosening it would hide a breaking edge), a shared environment added, or a member's `baseUrl` or `versionPath` changed in one (it decides where the tests run and where the release digest is read). A new `journey.yaml`, a `title` change or any other `environments` change (users, a removed environment) is info ([journeys.md](journeys.md))                                                                                                                                                                                                                                                    |
| `provider-contract-changed` | Every provider contract named by `service.yaml` dependencies (`http-stub`, `kafka`, `soap-stub` + WSDL/XSD imports, `iso8583-stub`, `ibmmq` + XSD imports, `sftp` formats + XML schemas) | Any provider contract file added, removed or changed (bytes compared after line-ending normalization), any dependency `contract`/`schema`/`spec`/`format` path repointed even to an identical file, any referenced file unreadable or unparseable (or URL/escaping import), or `service.yaml` failing to parse at head while base had provider contracts. Recordings under `deps/recordings/**` are info, never findings ([legacy.md](legacy.md))                                                                                                                                                                                                                                                                                                                                         |
| `invariants-changed`        | `services/<svc>/invariants.yaml`                                                                                                                                                         | An invariant is removed or the file is deleted; an existing invariant's `dependency`, `query` or `timeoutMs` changes; the file no longer parses or validates; an invariant is added whose dependency resolves in a non-disposable environment (shared data); what a dependency resolves to changes in any environment (`db` url or schema, the dependency entry, the app's mapping). A new invariant in a disposable-only service, or a `description` edit, is info ([invariants.md](invariants.md))                                                                                                                                                                                                                                                                                      |
| `dast-acceptance-changed`   | `services/<svc>/dast.yaml` (and the users and `ui:`/`mobile:` blocks of `service.yaml`)                                                                                                  | An accepted alert is new or wider (another plugin id, a path pattern whose text is not an accepted one, a later `until`, a higher or removed `risk` pin); a user the scan no longer runs as, or `users` set where the default applied; a named scan user's definition in `environments.*.users` changes; `ui:` is removed or `mobile:` added while a `dast.yaml` exists; `maxMinutes` is raised; the file is deleted while it held accepted alerts or users, or no longer parses. Removing or narrowing an entry, an earlier `until`, more users and fewer minutes are info ([dast.md](dast.md))                                                                                                                                                                                          |
| `tests-weakened`            | `services/<svc>/tests/**`, `services/<svc>/support/**` (and journeys' `tests/**`, `support/**`)                                                                                          | A source file is deleted; a file has fewer assertion calls (`expect…(`, comments ignored) than at the base; a scenario id `[ID]` in the base sources is in none of the head sources; a file gains `.fail(`, `.fixme(` or `.skip(`; a screenshot comparison accepts more: a new or changed `maxDiffPixels`, `maxDiffPixelRatio`, `threshold`, `mask`, `clip`, `stylePath` or `fullPage`, or `fullPage: true` removed                                                                                                                                                                                                                                                                                                                                                                       |
| `visual-changed`            | `services/<svc>/tests/**/__screenshots__/**/*.png`                                                                                                                                       | A committed visual baseline is changed or deleted (the image diff is in the run's evidence). A new baseline is info ([frontend.md](frontend.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `machinery-changed`         | the judge                                                                                                                                                                                | Any change to `vgate.yaml`, `.github/workflows/vgate.yml`, `.gitlab-ci.yml`, `.github/CODEOWNERS`, `.gitlab/CODEOWNERS`, `framework/`, `cli/`, `.claude/skills/`, `Taskfile.yml`, `playwright.config.ts`, `eslint.config.js`, `tsconfig.json`, `package.json`, `pnpm-lock.yaml`, `.prettierrc.json` or `.prettierignore`, or a file directly in the services directory                                                                                                                                                                                                                                                                                                                                                                                                                    |

A changed header rule counts as a finding even when it might be stricter. The guard cannot tell whether a new regex
or template accepts more, so a person decides.

## How CI uses it

In a merge request pipeline the guard runs next to the gate, from the same pinned `vgate` image. The judge never comes
from the merge request:

```bash
vgate guard --service "$SERVICE" --base "$CI_MERGE_REQUEST_DIFF_BASE_SHA" --json
```

- `auto` together with a green gate means the merge request may merge without anyone reviewing it.
- `needs-human` blocks the automatic merge until an approval from the owners of the flagged paths resolves it.
- `machinery-changed` exists because in CI the gate and the guard run from the image, not from the merge request's
  copy. A merge request that edits the judge is reviewed by a person, then released as a new image.

The pipeline wiring and the approval rule are described in [ci.md](ci.md).

## Limits

The guard compares text and structure, not meaning.

- **Assertions:** it counts assertion calls per file. It cannot tell whether a changed assertion is weaker, for
  example `toBe(201)` changed to `toBeGreaterThan(0)`, or whether an assertion moved into a helper outside `support/`.
- **Renames:** a renamed test file reads as one file deleted and one added, so it is flagged. A human confirms the
  rename.
- **Contract coverage:** request-side changes are checked only for newly required properties, bodies and parameters,
  not for removed request properties. Changes to enums, formats inside `oneOf` branches, and constraints such as
  `maxLength` or `minimum` are not compared. Security requirements (`security`, `securitySchemes`) are not compared
  either, by this rule or by the journey's `wiring` step that reuses it: a provider that newly requires an API key
  still reads as compatible, and only the journey's tests (a 401 at run time) catch it.
- **Code:** it never looks at application code. That is the gate's job, and a green gate is still required.

The code review of the tests remains the place to judge assertion strength. The guard makes sure that review happens
whenever an expectation got easier to meet.
