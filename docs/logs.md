# What the service writes to its logs

A service can pass every test and still leak: a debug line that prints the full card number, a one-time code in an
error message, a token in a request dump. Nobody notices until the log aggregator is searched, or an auditor does it.
The gate reads what the app wrote to its own output while the tests ran, and judges it for two things:

1. **No sensitive data in logs.** A card number, a credential, a one-time code or a value the service declares secret is
   a finding that fails the gate. The finding shows the line with the value masked, never the value.
2. **Logs that match their declared contract.** When the service says its logs are JSON with certain fields and levels,
   a line that is not JSON, lacks a field or uses another level is a finding that fails the gate.

It needs no change to the app: the gate captures the app container's standard output and standard error.

## Declaring it

```yaml
# service.yaml (every key is optional; an unknown key is refused)
logs:
  format: json # json | text. `required` and `levels` need json
  required: [timestamp, level, message] # fields every line must carry (dotted paths: trace.id)
  levels: [debug, info, warn, error] # the values `level` may take
  levelField: level # default level
  eventField: event # default event: what logs.expect({ event }) compares
  traceField: traceId # default traceId: where a line carries the request's trace id
  startup: strict # strict | lenient: lenient exempts the lines written before the app was ready from the contract
  sensitive:
    disable: [] # detectors to switch off: known, pan, secret, patterns
    patterns: # the service's own, by name; a pattern may not match the empty text
      nik: '\b[1-9]\d{15}\b'
    allow: [] # regular expressions; a hit whose MASKED form matches one is let through (never a `known` hit)
```

Without a `logs:` block the four detectors still run with their defaults and the contract is not checked (the verdict
says `declared: false`). A block that declares the logs makes "not measured" a reason for a person to look (below).

## What it catches

| Detector   | Finds                                                                                                                                                                                                                                                                                                                                                                         | Does not raise                                                                                                                                                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `known`    | A value the run itself handed out or used, by exact text: a one-time code `sms` returned, the card number, track 2, PIN and PIN block a terminal sent, a seeded user's password or token, a dependency's password, key or token, an app environment value named like a secret, and what a test passed to `logs.track()`. Also as a log prints it: JSON-escaped or URL-encoded | A value shorter than 4 characters (it is not searched, and the verdict says which); a digit code inside a longer number                                                                            |
| `pan`      | A 13-19 digit card number, whole or in groups of 4 (or the 4-6-5 of an Amex), whose first digits are a card issuer's and that passes the Luhn check                                                                                                                                                                                                                           | A 16-digit order id that fails Luhn, an already masked number (`411111******1111`), a UUID, a timestamp, epoch milliseconds, the digits of a decimal number, a number inside a hex-like identifier |
| `secret`   | `Bearer <token>` (with a digit in it), a JWT (three parts, a header that decodes to JSON with `alg`), a PEM private key (across lines), `password=` / `"password":` with a value                                                                                                                                                                                              | Prose ("send the Bearer token"), an empty, `null`, `***`, `[REDACTED]`, `<...>` or `${VAR}` value, `password_hash`                                                                                 |
| `patterns` | What the service's own `sensitive.patterns` match                                                                                                                                                                                                                                                                                                                             | Whatever its `allow` lets through                                                                                                                                                                  |

The first detector to claim a piece of text wins (`known`, then `pan`, then `secret`, then `patterns`); a line is
reported once per detector and name, with a count. A detector listed in `disable` raises nothing, but the lines the
check shows are still masked by it.

An environment value is searched only when it cannot be an ordinary setting: the Postgres password that equals its user
name, for instance, is not (it would match every line that names the database). Such a value is listed in the
verdict as not searched (`skippedKnown`), never silently dropped.

A finding says: the detector and its name, the line number in the capture, which test(s) it belongs to and how that was
decided, and the line with the value masked: a card number as its first 6 and last 4 digits, anything else as
`<N bytes>`, and the line clipped at 600 characters. The raw value is in no finding, no error, no report and no pushed
file.

## Which test a line belongs to

Every test has a **trace id**, and the HTTP client (`api`) sends it as a W3C `traceparent` on every call, with a span of
its own each time; a `traceparent` the test sets itself is never replaced. A service that logs the trace id from that
header (the `traceField`) lets the check attribute each line exactly. Otherwise, in order:

1. a line carrying a test's trace id belongs to that test (`attribution: trace`);
2. a line with a Docker timestamp inside the time window of one or more tests (500 ms of slack, corrected by the
   measured clock difference between Docker and the host) is attributed to them all, and the finding says it may
   belong to any of the N tests running then (`window`);
3. anything else belongs to the run (`run`): start-up or background work.

A test that only wants its own lines uses `logs` (below); a finding is never dropped because it could not be
attributed.

## In a test

```ts
test('[TRF-LOG-AUDIT] logs one audit event', async ({ api, logs }) => {
  await api.as('ops').post('/transfers', { body });
  const audit = await logs.expect({ event: 'transfer.completed', fields: { amount: '125000.50' } });
  audit.json; // the parsed line
  await logs.expectNone({ level: 'error', waitMs: 500 });
  const lines = await logs.lines({ match: /settlement/ }); // masked
  logs.track(someSecretTheTestMadeUp, 'sender token'); // the gate fails if any log ever prints it
});
```

- `expect({ event?, level?, fields?, match?, scope?, timeoutMs? })` waits (default 5000 ms) for a line of this test
  written after the test started that matches every given key, and returns it. `fields` compare deeply with the parsed
  JSON (by dotted path); `match` is a string or a regular expression on the line. It does not consume lines. It
  throws on timeout; the message says what it looked for and how many lines of this test it saw, with every line masked.
- `expectNone({ ..., waitMs? })` waits `waitMs` (default 2000) and throws when a matching line appeared. A query is
  required. **It throws when the capture is not running**, at any look: it could not look, so it cannot say that nothing
  was logged.
- `lines({ match?, scope? })` returns this test's lines, masked.
- `scope: 'run'` widens the query to every line of the run (the error message then says it may include other tests'
  lines). The default `'test'` takes only lines with this test's trace id.
- Options are validated: an unknown key, a `timeoutMs` that is not a positive whole number or a text log queried by
  `fields` is an error that says so.

## Evidence and the verdict

The gate (after its `test` step, for a service that starts its own environment) writes:

- `<reports>/logs/findings.jsonl`: one JSON object per finding, `{ service, kind, detector, name, line, tests,
attribution, masked, ... }`. Pushed with the gate's other reports (docs/push.md). The capture itself
  (`<reports>/logs/<service>/app.log`), the `known` values and the environment's secrets are never pushed.
- `verdict.logs`: `{ declared, captured, attributed, windowed, findings: { total, sensitive, contract, byDetector },
first (the first 20), unmeasured?, skippedKnown? }`. The text output says `LOG SENSITIVE`, `LOG CONTRACT`,
  `LOG NOT MEASURED` and `LOG NOTE` lines. The dashboard shows the same facts.

A finding **fails the gate** (`verdict: fail`, exit 1) like a failed test. A capture that could not be judged is never
clean: it says why in `unmeasured` (the capture stopped, it lost lines Docker still has, it holds no line, the service
runs from a `stack.sh`, or `vgate up` did not start one), and the leaks it did find are still reported.

`vgate decide`: a failed gate blocks as always, with the logs summary in the reason (`logs: 2 sensitive values (pan 1,
known 1) in 120 lines`). A service that **declares** `logs:` and whose logs were not measured is `needs-approval`: a
person confirms what the app wrote. For a service that does not declare it, "not measured" is a note in the comment.

## The guard

`vgate guard` flags, as `config-loosened`, a change to `logs:` that lets more through ([guard.md](guard.md)): the block
removed, `format` moved away from json, a `required` field dropped, `levels` removed or widened, `startup` made
lenient, a detector added to `sensitive.disable` (also against the defaults, for a service that had no `logs:`), a
form added to `sensitive.allow`, a `patterns` entry removed or changed.

## How the capture works

`vgate up` starts a detached `docker compose logs --follow --timestamps` of the `app` service into
`<reports>/logs/<service>/app.log`, and records when the app became ready (for `startup: lenient`). `vgate down` stops it.
An app run as a host `command` (docs/environments.md) is captured from its own output the same way. Before it
judges, the gate waits for the capture to catch up with what Docker holds, and gives up (unmeasured) when it cannot.

## Limits

- Only the `app` container's output is captured, not a dependency's. A service that ships logs straight to a collector,
  or writes them to a file inside the container, shows nothing here.
- A value transformed before it is logged (hashed, base64, truncated) is not seen; `secret` does not decode Basic auth.
- The `pan` detector knows issuer ranges of 2-6; vgate's own invented PAN prefix `999999` is found only by `known`
  (through a terminal or `logs.track`).
- A numeric one-time code or PIN is matched as a whole digit run, so it can coincide with an amount or a port.
- Output of an app run on the host has no timestamps: no window attribution, only the trace id.
- A UI test's page requests carry no `traceparent`, so a line they cause is attributed by window or to the run.
- Completeness is checked against Docker only when Docker can be asked.

## Not proven

Neither the whole `example-remit` stack with its IBM MQ container nor a real log aggregator has run in the repository's
build; the Docker proof (`framework/logs/logs-docker.test.ts`) runs a small app and the real `docker compose logs`.
`example-remit` carries a JSON log contract, an audit-event test and a seeded bug (`bugs/7-debug-logs-full-card.patch`)
that `prove-bugs.sh` expects the log check to catch.
