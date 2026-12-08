# Load budgets

A green gate says the service works. It cannot say the service still holds its latency and its error budget at the
traffic it must carry: a handler that gained a second query, a pool that is too small, a lock held across a call all
pass every functional test. `vgate resources` compares a change against the code it started from, with the test suite
as the workload. `vgate load` is absolute: scenarios you declare, at an arrival rate you declare, against budgets you
declare.

```bash
vgate load --service <name> [--scenario a,b] [--env <environment>] [--json]
```

## Declaring it

`services/<name>/load.yaml`. Unknown fields are refused, so a typo is never read as "no budget".

```yaml
scenarios:
  checkout:
    script: load/checkout.js # a k6 script in the service directory
    user: buyer # a seeded user of the environment; optional for a public endpoint
    rate: 50 # iterations per second, constant arrival rate
    duration: 60s # the measured window
    expectStatus: [200, 201] # optional: the statuses that count as success (below)
    budgets: { p95Ms: 300, p99Ms: 800, errorRate: 0.01 }
```

The file is plain YAML: one document, YAML 1.2, no anchors, aliases or merge keys (`<<`), no directives. A `%YAML 1.1`
header would change what `<<`, `yes`, `010` and `1:30` mean, and an alias lets one line change many numbers, so
`load.yaml` is refused if it uses any of them.

| Field          | Meaning                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `script`       | A `.js`, `.mjs` or `.ts` file inside the service directory (no `..`, no link out of it). It says what one iteration does.                               |
| `user`         | A user of `environments.<env>.users`. Its credential reaches the script (below). The scenario is not run if the user does not exist.                    |
| `rate`         | Whole iterations per second, 1 to 2000. vgate sets it; the script cannot.                                                                               |
| `duration`     | The measured window, 10 s to 10 m, whole seconds (`60s`, `2m`). vgate adds a 10 s warm-up before it that is never measured (pools and caches fill).     |
| `expectStatus` | Optional list of statuses (100 to 599) that count as success. Without it a response is an error from 400 up; with it, only these are fine.              |
| `budgets`      | At least one of `p95Ms`, `p99Ms` (milliseconds, above 0) and `errorRate` (a fraction from 0 to 1, `0.01` is 1 %). Over the measured window, calls only. |

**What an error is.** The proxy (below) counts a request as an error when its status is 500 or above, or 400 or above
unless you declared `expectStatus` (then exactly the statuses listed are fine and every other status, 302 and 500
alike, is an error), when the connection to the app failed, when the caller gave up before an answer, or when no answer
had come by the end of the window plus 10 s (a hung app). Whatever the script's own `check()` calls say is not judged:
the status the proxy saw is.

A scenario without an `errorRate` is held to 1 % anyway. Latency of calls that failed fast means nothing, so a service
that answers every call with a 500 in 2 ms must not pass a `p95Ms` budget. Say `errorRate: 1` if errors are the point.

The script gets `BASE_URL`, `TOKEN`, `AUTH_HEADER` and `AUTH_VALUE` (like `vgate perf`): the app's address, the user's
raw credential, and the header and value the service expects it in. `BASE_URL` is the measuring proxy under the name of
the app (`http://app:8080`): use it for every request; a request to anything else is refused by the network.

A scenario **without a `user`** is anonymous: `TOKEN`, `AUTH_HEADER` and `AUTH_VALUE` are not set at all, not set to an
empty string. A script for a public endpoint says so:

```js
const headers = __ENV.AUTH_HEADER ? { [__ENV.AUTH_HEADER]: __ENV.AUTH_VALUE } : {};
const res = http.get(`${__ENV.BASE_URL}/health`, { headers });
```

(`{ [__ENV.AUTH_HEADER]: ... }` on its own would send a header named `undefined`.) A user whose service takes no
credential is anonymous in the same way.

```js
// services/orders/load/checkout.js
import http from 'k6/http';
import { check } from 'k6';

export default function () {
  const res = http.post(`${__ENV.BASE_URL}/orders`, JSON.stringify({ sku: 'tea-125', qty: 1 }), {
    headers: { 'Content-Type': 'application/json', [__ENV.AUTH_HEADER]: __ENV.AUTH_VALUE },
  });
  check(res, { created: (r) => r.status === 201 });
}
```

## How it runs

By default `vgate load` starts a sealed environment of its own ([environments.md](environments.md)), runs the scenarios
one after another, and removes it. It refuses to start when an environment of the service is already running in the
project (`vgate up`): starting one would replace yours, and tearing it down would remove it. Stop yours first with
`vgate down`.

### Where the numbers come from

A k6 script shares k6's JavaScript runtime. It can patch `http.get`, add to or retag a metric, or write its own
summary; nothing k6 itself reports can be trusted as a measurement of a script that is under review. So **k6 measures
nothing that is judged.** Between k6 and the app sits a measuring proxy that vgate runs, and every latency, request
count and error comes from its record.

```
 k6 container ──(generator network, internal)──► proxy container ──(app network, internal)──► the app
   script + vgate's                               vgate's own files in                           the service
   entry script                                   a pinned Node image                            under review
```

- The proxy (`framework/load/proxy/`, a pinned Node image running vgate's own two files) times each request from the
  moment it arrives to the end of the app's answer, in a process the script cannot reach, and writes its figures to a
  directory only vgate and the proxy mount. The script cannot read them, so it cannot adjust to them.
- k6 and the proxy share one network and the proxy and the app another: **k6 can reach the proxy and nothing else**, not
  the app, a dependency, the edge proxy, the host or the internet. The proxy reaches the app and nothing else.
- The window is set by the proxy, not by k6's clock: at the instant the measured scenario starts, vgate's entry script
  sends one marker request to the proxy, and the proxy measures the declared window from there (100 ms earlier, because
  the marker races the first iteration). The first marker wins; a script that calls it again moves nothing.
- Percentiles are nearest-rank values of the requests that were measured, not interpolations.
- A request with no answer when the window and its 10 s grace end, or whose caller (k6) gave up on it, is counted, as an
  error, with the time it had waited as its latency. **A hung app is a breach**, not a missing number.

What k6 reports is a **health signal that can only make a result worse**: k6 exited with anything but 0, did not finish,
wrote no summary, ran fewer than 95 % of the target iterations, or dropped more than 1 % of them. It never improves a
result and none of its latencies, counts or error rates is used. A script that forges its summary, or its `http`
module, gains nothing: the proxy saw the requests that were made.

k6 runs from the official image, pinned to a version **and a digest** (`grafana/k6:2.4.0@sha256:d41bb79c...`, `K6_IMAGE`
in `framework/load/k6.ts`), the proxy from `node:24.23.0-alpine3.24@sha256:da569d43...` (`PROXY_IMAGE` in
`framework/load/measure.ts`), so a moved tag cannot change what is measured with. Both images are pulled before the
environment starts, never inside the timed run; a pull that fails is "not ready" (exit 3). Changing either is a change
to the judge. **k6 is AGPL-3.0.** vgate runs the unmodified image as a separate program with `docker run`, links none of
its code and ships none of it.

Both containers have a read-only root file system, no capabilities, no published port and memory and process limits;
k6 gets the script's directory and vgate's entry script read-only, the proxy its own two source files read-only and one
result directory. The user's credential reaches k6 through the environment of the docker client (a bare `-e TOKEN`),
never on a command line, and the proxy never sees it as anything but the header of a request it forwards.

**What the proxy costs.** It adds a hop. On an empty handler over loopback (`framework/load/proxy/server.test.ts`
prints it) a client sees about 1.5 to 2 ms more through the proxy; the figure vgate records is about 0.6 ms or less
above a direct call at the median, because it starts when the request reaches the proxy and does not include the
client's own hop. Budgets are judged against the recorded figure, so a budget of tens of milliseconds is not
affected, and one of a few milliseconds is. The proxy's own event-loop delay is recorded too: if it lags more than
50 ms at p99, the run is `inconclusive` (the proxy itself was saturated).

**vgate does not trust the script.** It writes the k6 configuration itself: an entry script that imports the service's
script and runs its default function (and `setup` and `teardown`, when it has them) under three scenarios of vgate's: a
warm-up and the measured window, both `constant-arrival-rate` at the declared rate, and the one-iteration marker. The
script's own `options` (scenarios, stages, thresholds) are never read.

The load is held to a bar of its own. Every one of these makes the scenario `inconclusive`: the machine or the script
could not produce the load, so no number can be trusted as a pass.

- the marker never arrived (the generator died or never reached the window), or the run was stopped before the window
  had elapsed;
- **zero requests** reached the app, or fewer than **95 %** of `rate x duration` (a script that sleeps too long for the
  virtual users vgate allows, a machine too small for the rate, a generator that was killed). The count is of requests
  that reached the app, so a script that makes two requests per iteration is held to the same floor;
- the proxy left no result, or one that is not a result, or lagged past 50 ms at p99;
- the health signal above: k6 exited abnormally or timed out, wrote no summary, ran fewer than 95 % of the iterations
  or dropped more than 1 %;
- a budgeted number is missing.

A broken budget stays a `breach` even then: with less load than declared the real figure is no better. A generator that
died (killed for memory, say) after a few requests is `inconclusive` and the reason says how k6 ended.

Virtual users are sized from the rate: `ceil(rate / 2)` (10 to 250) pre-allocated, up to `ceil(rate * 1.5)` (20 to 500).
Iterations that hold a user for longer than a second at a high rate therefore drop and the run is inconclusive. That is
the point: a scenario that only holds because the generator fell behind has not held.

## The verdict

`vgate load` writes `<reports>/load.json` and `load.md`. The JSON is a `vgate.load/1` check report
(`packages/schema/checks.ts`, the shape shared with `vgate dast` and `vgate invariants`), bound to the commit and
signed when a signing key is configured, like `resources.json`.

```json
{
  "schema": "vgate.load/1",
  "kind": "load",
  "service": "orders",
  "environment": "local",
  "sealed": true,
  "verdict": "breach",
  "reasons": ["checkout p95 412 ms > 300 ms at 50/s"],
  "findings": [{ "severity": "block", "id": "checkout.p95", "detail": "checkout p95 412 ms > 300 ms at 50/s" }],
  "details": {
    "k6": "grafana/k6:2.4.0@sha256:d41bb79c...",
    "proxy": "node:24.23.0-alpine3.24@sha256:da569d43...",
    "scenarios": [
      {
        "name": "checkout",
        "rate": 50,
        "achievedRate": 50,
        "durationS": 60,
        "requests": 3000,
        "p50Ms": 88.1,
        "p95Ms": 412.3,
        "p99Ms": 690.4,
        "maxMs": 1180,
        "errorRate": 0,
        "budgets": { "p95Ms": 300, "p99Ms": 800, "errorRate": 0.01 },
        "state": "breach",
        "why": "checkout p95 412.3 ms > 300 ms at 50/s"
      }
    ]
  }
}
```

A number the proxy did not measure is `null`, never 0. `requests` and `achievedRate` count requests that reached the app
in the window (`achievedRate` per second). A breach shows enough digits that the two sides of `>` differ: `p95 300.04 ms

> 300 ms`, never `300 ms > 300 ms`.

| Verdict          | When                                                                                            | Exit |
| ---------------- | ----------------------------------------------------------------------------------------------- | ---- |
| `pass`           | every scenario held every budget, and the declared load reached the app                         | 0    |
| `not-applicable` | the service has no `load.yaml`                                                                  | 0    |
| `breach`         | a budget was broken: one `block` finding each (`checkout.p95`, `checkout.p99`, `.errorRate`)    | 1    |
| `inconclusive`   | a scenario could not be measured, was not run, or `load.yaml` does not load: one `approve` each | 1    |
|                  | not ready: Docker missing, the environment did not start, one already running                   | 3    |
|                  | a run that is not sealed (below) without `allowLoad: true`                                      | 2    |

`vgate load --scenario a` runs only `a`. The other scenarios appear in the report as `inconclusive` ("not run"), and
`details.partial` is `true`: a run that skipped a scenario never reads as a pass. Run every scenario before you push.

k6's own output, the proxy's record and the app's logs go to `<reports>/load/` for a person: `<scenario>.k6.log`,
`<scenario>.summary.json` (k6's health signal), `<scenario>.proxy.json` (what the proxy recorded, by status) and
`app.log`. Credentials and card numbers (any 13 to 19 digits that pass the Luhn check) are cut out of the report and of
every saved file, the summary included.

A `load.yaml` that does not parse, or names a script that is missing, a user that does not exist or a script that
leaves the service directory, is `inconclusive` with the reason. It is never read as "no scenarios".

## Runs that are not sealed

A run is **sealed** when vgate starts the service's own disposable environment ([environments.md](environments.md)),
puts the app on private networks, and removes everything afterwards. Anything else is load on something vgate does not
own, and it needs `environments.<env>.allowLoad: true`, a decision written in `service.yaml` ([after-deploy.md](after-deploy.md)):

- a shared environment such as staging or production;
- a stack the person started (a service without an `environment:` block, started by its `stack.sh`);
- an environment vgate starts whose app runs as a **host command**, not in a container: it is reached through the host.
  A disposable environment is no exception, because `disposable` says what the tests may break, not what a load may
  reach.

Without it `vgate load` exits 2 before anything is started (or, for the host-command app, stops what it started). With
it, `vgate load --env staging` uses the running environment as it finds it: it starts nothing and stops nothing, and
the proxy reaches it by its `baseUrl` over Docker's default network (k6 still reaches only the proxy). The report says
`sealed: false`, and `vgate decide` ignores such a report: only a disposable environment the run started itself proves
a pull request. `vgate perf` keeps its own, older rule (a non-disposable environment needs `allowLoad: true`).

## The guard

`vgate guard` reads `load.yaml` as an expectation. Rule `load-budget-loosened` needs a human when:

- a scenario is removed (a rename counts: the old name is removed);
- `p95Ms`, `p99Ms` or `errorRate` is raised, or removed (the declared budget is gone). **Budgets are compared as the run
  judges them**: an `errorRate` left out is the implicit 0.01, so `errorRate: 1` added to a scenario that declared none
  is a loosening, `errorRate: 0.005` added is a tightening, and writing `0.01` out changes nothing;
- `expectStatus` accepts a status that was an error (adding `404`, or dropping the list when it was narrower than the
  default);
- `rate` is lowered or `duration` is shortened;
- a scenario's `script` path or `user` changes;
- `load.yaml` is deleted, or no longer loads;
- a k6 script, or any file in the directory it sits in, that existed at the base is changed or deleted. The script
  decides what is measured, and a helper it imports decides as much as it does. (A script in the service root is
  watched as that one file, not the whole service.);
- the `service.yaml` entry `environments.<env>.users.<user>` of a user a scenario runs as is **changed or removed**
  (its token, role or anything else; the values are never printed). A cheaper role, a key that is refused or a user with
  no data changes what is measured without touching `load.yaml`. A new entry is info.

The `environment:` block (the app's build, its settings, its dependencies) is not guarded by this rule: it is the change
under test, the thing `vgate load` exists to judge, and it is reviewed like any change to the service.

Tightening a budget, raising the rate, lengthening the window, adding a budget, adding a scenario and adding a new
script file are automatic.

## `vgate perf`

`vgate perf` (a k6 smoke run outside the gate, no proxy and no verdict) runs from the same pinned image: the whole
service directory is mounted read-only, so a script in a subdirectory of `perf/` (`--script api/list`) and the files it
imports work, and the summary goes to `<reports>/perf`. The container is read-only, unprivileged (it runs as you, so the
summary directory is not made world-writable), without capabilities and bounded in processes and memory. It needs
Docker instead of a local k6. Its behaviour is otherwise as before, including the `allowLoad` rule.

## Limits

- **The script is trusted as far as its review goes.** The proxy stops it forging a number, not choosing its requests:
  it can make a bad budget easy to meet by what it asks for (a cheap endpoint, a request that is not the one the users
  make). The guard sends every change to a base scenario's script, and to the users it runs as, to a person for that
  reason. A new scenario with a new script is automatic, and a person reads it only if the merge request asks them to.
- **Service code can tell a load run from real traffic.** The proxy forwards the request as k6 sent it: `Host` is
  `app:8080` and `User-Agent` is k6's. A service that sniffs them can answer a load run differently, and nothing here
  detects that.
- **`check()` is not judged.** k6's checks run in the script and are ignored; the status the proxy saw is what counts. A
  check that is stricter than the status (a body, a field) is a test for `vgate test`, not a load budget.
- **Load shedding is not detected.** A service that answers fast `200`s to turn load away (a cached or empty body, a
  rate limiter that answers 200) meets every budget here. Declare `expectStatus` only for statuses that are real
  answers, and read the body in a functional test; `429` and `503` are errors by default.
- **The proxy is a hop.** Its cost is stated above. It also terminates keep-alive and re-opens connections to the app:
  the app sees the proxy's connections, not k6's, so a connection-per-client limit is not exercised the way production
  would.
- The generator, the proxy and the app share one machine. A rate the machine cannot carry shows up as `inconclusive`, not
  as a slow app. For numbers you can compare across runs, run `vgate load` on the same kind of runner.
- A seeded user's credential is fixed for the run: a session that expires inside a long window is not renewed.
- One iteration is one call of the script's default function. A script that needs shared state across iterations has
  `setup`, which runs once. A script that makes more than one request per iteration is counted by requests (the rate
  floor is on requests that reached the app, and the generator's health on iterations).
- The window is at most 10 minutes: this is a budget check, not a soak test, and it will not show a leak that needs
  hours (`vgate resources` and `vgate canary` look at those).
- Latency is what the proxy sees on the private network, from the app's own address. It leaves out any edge proxy, TLS
  terminator or CDN the production traffic crosses, and the proxy's own hop to the client.
- A script imports only files in its own directory (`import './lib.js'`); one that reaches outside it fails to load and
  the scenario is `inconclusive`.
- What a scenario reads is what the database holds. The example service seeds ten customers with twenty charges each
  (`services/example-payments/load/seed.sql`, the `postgres` dependency's `seed`), so the `list-charges` scenario reads
  twenty real rows per request rather than an empty result; a scenario over an empty table measures an index, not a
  workload. Say in the scenario's script how many rows it expects.
