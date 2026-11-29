# Resource budgets

A green gate says the service still does what its contract says. It cannot say the change kept it fast and lean: a
handler that opens a database connection per request and never returns it, a cache that grows forever, a query that
went from 4 ms to 40 ms all pass every functional test. An agent that writes such a change has no reason to notice,
and a person reviewing a diff rarely does either. `vgate resources` measures it, against the code the change started
from, and `vgate decide` holds the pull request to the result.

```bash
vgate resources --service <name> --base <merge base> [--rounds 5] [--timeout 20m] [--json]
```

## What it measures

The same workload runs against two copies of the app built side by side, each in its own sealed environment
([environments.md](environments.md)):

- **base**: the merge base's code;
- **head**: the change's code (HEAD plus uncommitted changes, like `vgate mutate`).

The base side is the merge base exactly as it was committed: its own code, tests, `service.yaml`, seed data,
migrations and budgets, with nothing from the change written into it. The change side is the change's app code and
its `environment:` block (its code may need a new dependency or setting), with every other file under the services
directory (tests, support code, shared helpers, the contract) taken from the merge base. Neither touches your working
tree, your running stack or your reports.

**The workload that compares them is the merge base's own tests**: the service's API suite as it is on the base (or
the tests the base's `budgets.workload.grep` selects), run against both sides. Those tests are already merged, so the
change cannot steer what is measured: it cannot move a tag onto a cheap test, skip the path it slowed down, or make
the base look worse. A setting the change makes in its own `environment:` is measured as part of the change.

The run refuses to compare, and is `inconclusive`, when the services directory holds a symbolic link, and it removes
any `node_modules` committed there (asking a person why it was). The base runs before any of the change's test code
runs on the machine, and its checkout is checked before every base round: a base tree modified during the run stops
it, `inconclusive`.

Tests the change adds (ones the base does not have) then drive a **second phase on the change alone**, so new code
paths are measured too: it is held to the same leak rules, with no base growth to subtract, and to the ceilings. A
service that is new in the change has only this phase, and its run is `inconclusive`: there is nothing to compare
against.

Each side gets one
warm-up round that is never measured (JIT, connection pools, caches fill), then `rounds` measured rounds, alternating
base, head, head, base, ... so a runner that slows down during the run slows both. Rounds never overlap. After each
round the app is left to settle and its processes are sampled while idle; during a round the peak memory is sampled.

| Signal  | Read from                                                                                                                 | Judged as                                                                                                                                                                            |
| ------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| fds     | open file descriptors of every app process                                                                                | must return to idle after a round. Steady growth, beyond the tolerance and beyond what the base itself gained, is a **leak: blocked**                                                |
| tcp     | established outbound TCP connections in the app's network namespace (client keep-alive to the app's own port not counted) | same: a connection pool that never gives back is a **leak: blocked**                                                                                                                 |
| threads | threads of every app process                                                                                              | same: a thread or goroutine per request that never ends is a **leak: blocked**                                                                                                       |
| memory  | resident memory (RSS) of every app process                                                                                | idle growth per round beyond the base's: steady is a **leak: blocked**, noisy **needs a person**; peak above `peakMb` **blocked**, above the base by `regressPct` **needs a person** |
| latency | each call's duration, per operation, from the tests' own HTTP client                                                      | p95 above a ceiling **blocked**; slower than the base by `regressPct` (and `minDeltaMs`), consistently across rounds, **needs a person**                                             |
| cpu     | CPU seconds the app used per round                                                                                        | more than the base by `regressPct` **needs a person**                                                                                                                                |

Handle counts are close to deterministic, so they block. Memory is deterministic only when it grows steadily. Latency
and CPU on a shared CI runner are noisy, so a relative regression asks a person and only an absolute ceiling you set
blocks.

### How the app is sampled

- **Sealed environment** (the app runs as a container): a small probe container joins the app container's process
  and network namespaces and reads `/proc`. It works for any language and any image, including distroless, and needs
  nothing inside the app's image. Every signal is measured.
- **Host app** (`stack.sh` or `environment.app.command`): the app's process tree, found from the port it listens on,
  is read from `/proc` on Linux and with `ps` and `lsof` on macOS. Whatever cannot be read is **unmeasured**, which
  needs a person: a sealed environment gives complete evidence.

A signal that could not be measured is never counted as zero.

## Budgets

Every key is optional. Without a `budgets:` block the defaults below apply: relative regressions and leaks are judged,
and no absolute ceiling exists until you write one.

```yaml
# regression/orders/service.yaml
budgets:
  workload:
    grep: '@perf' # the tests that drive the run (default: the whole API suite)
    rounds: 5 # measured rounds per side, after one warm-up each (default 5, minimum 3)
  latency:
    regressPct: 20 # p95 per operation slower than the base by more than this: needs a person (default 20)
    minDeltaMs: 5 # differences below this never count (default 5)
    p95Ms: 500 # any operation's p95 above this: blocked (no default)
    operations:
      'POST /orders': { p95Ms: 300 } # one operation's ceiling: blocked above it
  memory:
    peakMb: 512 # peak RSS above this: blocked (no default)
    regressPct: 25 # peak RSS above the base's by more than this: needs a person (default 25)
    leakMbPerRound: 2 # idle RSS growth per round beyond the base's that is a leak (default 2; at least 1% of the base's idle RSS)
  cpu:
    regressPct: 30 # CPU seconds per round above the base's by more than this: needs a person (default 30)
  handles:
    tolerance: 2 # extra fds / connections / threads allowed after a round (default 2)
```

The run judges by the **stricter** of the merge base's budgets and the change's: a pull request can tighten a budget
at once, but a looser one takes effect only after it merges, and the guard asks a person about it first
(`config-loosened`: a ceiling raised or removed, a tolerance or percentage raised, fewer rounds, a different `grep`;
a new `budgets:` block is compared with the defaults, so it cannot start out looser than them).
The workload's `grep` is always the base's (no `grep` there, or no `budgets:` block, means the whole suite), so a
change cannot narrow the workload away from the code it slowed down.

Latency is compared per operation (`METHOD /path/{template}`) over successful calls (status below 400), using each
round's p95 and the median of those across rounds. An operation needs at least 3 calls on a side to be compared; one
that only the change serves (a new endpoint) is held to the ceilings alone.

## The verdict

`vgate resources` writes `<reports>/resources.json` (`vgate.resources/1`), bound to the commit and the merge base like
a gate verdict, and signed when a signing key is configured.

| Verdict          | When                                                                                                 | Exit |
| ---------------- | ---------------------------------------------------------------------------------------------------- | ---- |
| `pass`           | nothing blocks or needs a person (improvements are shown as notes)                                   | 0    |
| `not-applicable` | the change touches none of the service's source                                                      | 0    |
| `regressed`      | a regression vs the base, a noisy growth, a leak the base has too, or an unmeasured signal           | 1    |
| `breach`         | a leak or an absolute ceiling                                                                        | 1    |
| `inconclusive`   | the run cannot tell: the workload failed, ran no test or shrank, the base would not start, a timeout | 1    |
|                  | not ready: Docker or the runtime missing, the change's app does not start                            | 3    |

The report lists every finding with the numbers for both sides, so an agent can fix a leak without a person: which
signal, how much per round, on which side, against which limit.

Three rules keep the run from passing on what it did not see:

- **The change's own numbers are always judged.** When the base would not start or the run ran out of time, the
  change is still held to the ceilings and to its own growth; a leak or a breached ceiling is `breach` even then.
- **A leak is never excused.** When both sides grow, the finding is a leak the base has too: it needs a person, never
  passes as a note.
- **Both sides must do the same work.** A round in which no test ran, a different number of tests per side, an
  operation called a different number of times on each side, a failing test on the change's side, fewer rounds than
  the budget asks, or no call recorded through vgate's HTTP client make the run `inconclusive`. A change that alters
  behaviour the base's tests check therefore needs a person, which the guard asks for anyway.

## How `vgate decide` uses it

With `policy.resources: required` in `vgate.yaml`, every change that touches a service's source needs that service's
current `resources.json` (same merge base, same tree):

| Evidence                                   | Decision         |
| ------------------------------------------ | ---------------- |
| `breach`                                   | `blocked`        |
| missing, stale, or from another merge base | `blocked`        |
| `regressed` or `inconclusive`              | `needs-approval` |
| `pass` or `not-applicable`                 | no effect        |

Missing evidence blocks rather than asking a person, because producing it is the author's job, not the reviewer's:
an agent re-runs `vgate resources`. Without the policy, evidence that is present still counts (a measured leak blocks
whether or not the project required the measurement), but evidence is not required.

Of two reports for one service the worse wins, as for every other kind of evidence.

## Limits

- The workload is the test suite, not production traffic: a leak that needs a code path the tests never take, or
  hours to show, is not seen. `vgate canary` watches the deployed version ([after-deploy.md](after-deploy.md)); an
  escape becomes an incident and a test ([learning-loop.md](learning-loop.md)).
- Throughput under concurrency is not measured: the rounds run the suite as it is written. A dedicated load test
  remains `vgate perf` (k6), outside the gate.
- Web frontends (`ui:` services) are held to their web-vitals budgets ([frontend.md](frontend.md)); the browser's JS
  heap is not yet measured.
- CPU time on a shared runner varies; that is why only a relative regression is judged for it, and it never blocks.
- The second phase runs the change's own new tests, which the change wrote: a test written to behave differently
  under measurement is not detected there. The comparison, driven by the base's tests, is not exposed to this.
- An app written to behave differently while it is measured is not detected.
- A service whose app is a prebuilt image (`environment.app.image`), or built from outside the repository, cannot have
  its base built: its run is `inconclusive`.
- An app that restarts its workers every few requests, or the process, hides a slow leak from a run this short.
- In CI, the run and the change's code share one job. Sign the evidence (a key the change's code cannot read) so a
  process the change leaves behind cannot rewrite `resources.json` before it is collected, as for every evidence file
  ([ci.md](ci.md)).
- A host app (`stack.sh`) that only forwards to a container it starts is measured as unmeasured: declare
  `environment:` so the probe reads the container itself.
