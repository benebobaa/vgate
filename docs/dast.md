# Dynamic security scan (DAST)

A green gate says the service does what its contract says. It cannot say a stranger cannot make it do more: an
endpoint that reflects a value into an HTML page, an error that prints a SQL statement, a cookie without its flags, a
header that lets a browser guess a content type. An agent that writes a handler has no reason to think of these, and a
person reviewing a diff rarely probes them. `vgate dast` attacks the running service with OWASP ZAP and holds the pull
request to what it finds.

```bash
vgate dast --service <name> [--json]
```

## What it does

1. Starts the service's **sealed environment** ([environments.md](environments.md)): the app built from the code under
   test, its dependencies, a network with no route out.
2. Starts ZAP from a pinned image (`zaproxy/zap-stable`, Apache-2.0, a tag at least two weeks old, built for amd64 and
   arm64) as one more container **on that network only**. It reaches the app by its address inside the environment and
   nothing else.
3. Runs the scans below, one ZAP container per scan, and removes everything afterwards, however the run ends.
4. Judges the alerts (below) and writes `reports/dast.json` and `reports/dast.md`. ZAP's own HTML, JSON and Markdown
   reports are kept for a person under `reports/dast/<scan>/`.

| Scan     | When                       | What                                                                                                        |
| -------- | -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| API scan | the service has a contract | `zap-api-scan.py`, driven by the vendored OpenAPI file: passive rules and active attacks on every operation |
| Baseline | the service has a `ui:`    | `zap-baseline.py`: spiders the app's pages and runs the passive rules                                       |

Each scan runs **anonymously**, and **once as each user** in `dast.yaml` (default: the first seeded user that has a
token or a password). A user's credential comes from the environment's own seeded users
([auth.md](auth.md): a token, a session login or a Keycloak password), so the scan sees what that role sees. It is
handed to ZAP through a file mounted read-only and set with ZAP's replacer on every request: it is never on a command
line, never in a file under `reports/`, and never in the report. ZAP's own files are scrubbed of it in every form a
scanner or a web stack gives it (as is, URL-encoded, base64, JSON- or HTML-escaped, and the pieces of a cookie or a
Basic/Bearer header), through a temporary file and a rename; a file that cannot be cleaned is deleted and the run is
`inconclusive`. Anything in the output directory that is not a plain file (a link, a directory) is removed first. The
credential file is deleted as soon as its scan is over.

The user is logged in **again right before each of its scans**, not once at the start: a Keycloak access token lives
about five minutes, and a scan that waits behind others must not carry one that has expired. A token that expires
**during** a long scan cannot be refreshed (the scan's headers are fixed when ZAP starts): the rest of that scan is
rejected, which the run notices (below) and calls `inconclusive`. Give a long-running API a token lifetime longer than
`maxMinutes`, or keep `maxMinutes` below it.

A scan as a user must actually be let in. The hook counts the HTTP status codes ZAP saw; a user scan is `inconclusive`
when **90 % or more** of its answers were 401 or 403, or when anonymous was mostly turned away (50 % or more) and the
user was not turned away at least 20 points less. Every scan is `inconclusive` when 90 % or more of its answers were
404 (the contract's paths are not where the app serves them: check the `servers` base path of the contract and the
`ui.baseUrl` of a UI service) or when the counts cannot be read. The shares are in the report
(`details.scans[].rejectedShare`, `notFoundShare`). A user whose role is meant to be refused almost everywhere cannot be
scanned this way: scan as one that is let in.

The contract ZAP reads is a copy of the vendored one with its `servers` pointed at the app inside the environment. The
first server's base path is kept (`/v2`, `api/v2`, `https://{host}/v2` with the variables filled from their defaults); a
variable in the path with no default is refused. A production URL in the contract is never where the scan goes. The
baseline scan starts at the app's root, under the path of `ui.baseUrl` when it names one; a `ui.baseUrl` on another
host than the environment's is not followed (no baseline scan, `inconclusive`).

A contract that refers to another file (`$ref:
./common.yaml#/...`) cannot be copied as one file: the run is `inconclusive` until the contract is bundled.

## Where it may run

Active scanning sends hostile requests and creates data, so it runs **only in a sealed, disposable environment**. Any
other is refused (exit 2) with no option to override it:

- an environment that is not `disposable: true`,
- a service with no `environment:` block (a service started by its `stack.sh` is never attacked),
- an environment with `sealed: false`, or an app that is not a container.

ZAP cannot reach anything outside the environment: the network is Docker's internal one (no gateway), its resolver is
the environment's own (a name outside it is refused and logged), and ZAP itself is told not to look for updates, news
or add-ons. A name it still asked for is listed as a note in the report.

## `dast.yaml`

Optional, in the service directory. Unknown fields are refused.

```yaml
# regression/payments/dast.yaml
users: [buyer] # seeded users to scan as, besides anonymous (default: the first seeded user)
maxMinutes: 10 # the time cap of all scans together, 1..60 (default 10)
accepted: # alerts a person accepted
  - alert: 10038 # ZAP's plugin id
    path: '^/docs(/.*)?$' # optional regex on the URL path; absent: every path
    risk: Medium # optional: the highest risk this acceptance covers
    reason: CSP is not applicable to the JSON API
    until: 2027-03-01 # required, at most a year ahead
```

An acceptance needs a reason and an end date. It covers the alerts of that plugin on the paths its regex matches, and
nothing else. The regex must match the **whole path** (the path alone, without the query string): `/docs` accepts
`/docs` and nothing longer, so a short pattern can never accept more than it names. To accept a prefix, say so:
`^/docs(/.*)?$`. A pattern longer than 200 characters, with a back reference, or that repeats a group which itself
repeats or branches (`(a+)+`, `(a|aa)*`: exponential on a long path) is refused when the file is read.

`risk` pins the highest risk an acceptance covers. An alert that has since risen above it (Medium accepted, now High)
is not covered: the run is `needs-review`, with a finding that says so. Without `risk` the acceptance covers any risk of
that plugin. A user may not be called `anonymous` (the scan with no identity has that name).

`maxMinutes` is the time of the scans together; the image pull and the environment's start have their own limits and
are not counted. A scan that has under 8 seconds left is not started (ZAP needs longer than that to come up) and the
run is `inconclusive`.

## The verdict

| Verdict          | When                                                                                                             | Exit |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- | ---- |
| `pass`           | no High or Medium alert is unaccepted (Low and Informational are listed as notes)                                | 0    |
| `not-applicable` | the service has no contract and no `ui:` block                                                                   | 0    |
| `breach`         | a High or Medium alert (confidence above False Positive) that no live acceptance covers                          | 1    |
| `needs-review`   | an accepted alert whose `until` has passed: its alerts are approve findings                                      | 1    |
| `inconclusive`   | a scan hit `maxMinutes`, ZAP exited abnormally, sent no request, left no readable report, or a user was rejected | 1    |
|                  | not ready: Docker or the ZAP image missing, the environment does not start, a bad `dast.yaml`                    | 3    |

A finding is named `<plugin id>:<path>` (`40018:/charges`): `SQL Injection on GET /charges (risk High)`. An accepted
entry that matched nothing in the run is a note (stale: remove it). A scan that measured nothing is never a pass: one
good scan does not excuse another that was cut, crashed or sent no request, and a High alert found in a cut scan is
still a breach.

`reports/dast.json` is a `vgate.dast/1` document ([push.md](push.md) carries it like the other checks), bound to the
commit and signed when a signing key is configured:

```json
{
  "schema": "vgate.dast/1",
  "kind": "dast",
  "service": "payments",
  "sealed": true,
  "verdict": "breach",
  "findings": [{ "severity": "block", "id": "40018:/charges", "detail": "SQL Injection on GET /charges (risk High)" }],
  "details": {
    "zap": "2.17.0",
    "scans": [
      {
        "kind": "api",
        "as": "anonymous",
        "urls": 4,
        "requests": 310,
        "durationS": 80,
        "rejectedShare": 0.03,
        "notFoundShare": 0.07
      }
    ],
    "alerts": [
      {
        "pluginId": "40018",
        "name": "SQL Injection",
        "risk": "High",
        "confidence": "Medium",
        "method": "GET",
        "path": "/charges",
        "param": "customer",
        "evidence": "syntax error at or near \"'\"",
        "accepted": false
      }
    ]
  }
}
```

Evidence is ZAP's request and response snippets with every credential shape, card number and the injected credential
masked, cut to one line.

## How `vgate decide` uses it

With `policy.dast: required` in `vgate.yaml`, a change that touches a service's source needs that service's current
`dast.json`. A `breach` blocks; missing, stale or `inconclusive` evidence, and `needs-review`, need a person.

**Services with no contract and no `ui:` block are `not-applicable`**, and so is a mobile-only service: they have
nothing for ZAP to scan. Under `policy.dast: required` the decide step treats that as needing a person, so the first
time one is changed somebody confirms there is truly no HTTP surface. A service that has a contract but no sealed
environment is not not-applicable: `vgate dast` refuses it (exit 2) and it needs the environment declared first.

## The guard

`dast.yaml` decides what the scan accepts, as whom it scans and how long it may take, so each loosening needs a person
(`dast-acceptance-changed`, [guard.md](guard.md)):

- an accepted alert that is new or wider: another plugin id, a path regex whose **text** is not the same as an accepted
  one (only an entry with no `path` accepted every path; the rule never decides by what a pattern happens to match), a
  later `until`, a higher or removed `risk` pin;
- a user the scan no longer runs as, or `users` set where the default (the first seeded user) applied;
- the definition in `service.yaml` (`environments.*.users`) of a user the scan runs as (or of the first seeded user when
  none is named): changing the role or credential of the identity changes what is scanned;
- `ui:` removed from `service.yaml` (no baseline scan) or `mobile:` added (no API scan) while a `dast.yaml` exists;
- a higher `maxMinutes`;
- `dast.yaml` deleted when it held accepted alerts or users, or no longer parsing.

Removing an accepted entry, narrowing it, an earlier `until`, more users and fewer minutes are automatic.

## Limits

- ZAP finds what it finds. A clean scan is not a penetration test: logic flaws, authorisation between two users of
  one role and anything behind a flow the contract does not describe are not seen. Each scan runs as one identity.
- The API scan is only as good as the contract: an operation the contract omits is not attacked.
- The baseline scan starts at the app's root and follows links; a page behind a login the spider cannot make is not
  seen, and a single-page app that renders in the browser is crawled as its HTML shell.
- Time. ZAP starts in tens of seconds and an active scan of a small API takes minutes per identity: with two identities
  plan for 10 minutes or more, and raise `maxMinutes` for a larger API (the guard asks a person). A scan cut by it is
  `inconclusive`.
- ZAP's JVM is held to 1 GB and its container to 1.5 GB, next to the environment it scans.
- The run scans the working tree's app and its own contract and `dast.yaml`; a change that edits `dast.yaml` is read
  by a person (the guard rule above), and one that removes an operation from the contract is `contract-breaking`.
- Two runs of one service at once share one environment name and stop each other: run one at a time.
- A signal (Ctrl-C, SIGTERM) removes the ZAP container and stops the environment the run itself started, and starts no
  further scan.
