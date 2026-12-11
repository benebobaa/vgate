# Resource budgets

A green gate says the service still does what its contract says. It cannot say the change kept it fast and lean: a
handler that opens a database connection per request and never returns it, a cache that grows forever, a query that
went from 4 ms to 40 ms all pass every functional test. An agent that writes such a change has no reason to notice,
and a person reviewing a diff rarely does either. `vgate resources` measures it, against the code the change started
from, and `vgate decide` holds the pull request to the result.

```bash
vgate resources --service <name> --base <merge base> [--rounds 5] [--timeout 20m] [--profile] [--json]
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

| Signal  | Read from                                                                                                                           | Judged as                                                                                                                                                                            |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| fds     | open file descriptors of every app process                                                                                          | must return to idle after a round. Steady growth, beyond the tolerance and beyond what the base itself gained, is a **leak: blocked**                                                |
| tcp     | established outbound TCP connections in the app's network namespace (client keep-alive to the app's own port not counted)           | same: a connection pool that never gives back is a **leak: blocked**                                                                                                                 |
| threads | threads of every app process                                                                                                        | same: a thread or goroutine per request that never ends is a **leak: blocked**                                                                                                       |
| memory  | resident memory (RSS) of every app process                                                                                          | idle growth per round beyond the base's: steady is a **leak: blocked**, noisy **needs a person**; peak above `peakMb` **blocked**, above the base by `regressPct` **needs a person** |
| latency | each call's duration, per operation, from the tests' own HTTP client                                                                | p95 above a ceiling **blocked**; slower than the base by `regressPct` (and `minDeltaMs`), consistently across rounds, **needs a person**                                             |
| cpu     | CPU seconds the app used per round                                                                                                  | more than the base by `regressPct` **needs a person**                                                                                                                                |
| queries | statements the app's database ran (PostgreSQL, MySQL, MariaDB), per operation or test when the tests could be counted one at a time | steadily more than the base by `regressPct` and `minDelta` in **every** round: **blocked**; in some rounds only: **needs a person**; a per-call ceiling is **blocked** above it      |
| calls   | requests the app made to each stubbed dependency (WireMock, the gRPC, ISO 8583 and SOAP simulators), per operation or test          | same as queries, per dependency; a dependency the base never called is a note                                                                                                        |
| bytes   | size of each response body, per operation (p95)                                                                                     | larger than the base by `regressPct` and `minDelta`, consistently across rounds, **needs a person**; p95 above an operation's `p95Bytes` **blocked**                                 |
| sizing  | the Kubernetes requests and limits the service ships, against the memory and CPU the test workload used                             | **a note, never a verdict** (see Right-sizing)                                                                                                                                       |

Handle counts are close to deterministic, so they block. Memory is deterministic only when it grows steadily. Latency
and CPU on a shared CI runner are noisy, so a relative regression asks a person and only an absolute ceiling you set
blocks.

Work counters are deterministic too: a handler that runs a statement per row, or calls a provider twice, does so in
every round, so a rise that **every** paired round shows blocks, and one that only some rounds show asks a person.

### How the app is sampled

- **Sealed environment** (the app runs as a container): a small probe container joins the app container's process
  and network namespaces and reads `/proc`. It works for any language and any image, including distroless, and needs
  nothing inside the app's image. Every signal is measured.
- **Host app** (`stack.sh` or `environment.app.command`): the app's process tree, found from the port it listens on,
  is read from `/proc` on Linux and with `ps` and `lsof` on macOS. Whatever cannot be read is **unmeasured**, which
  needs a person: a sealed environment gives complete evidence.

A signal that could not be measured is never counted as zero.

### Work counters: statements, calls, bytes

The slowest regressions are not slow on a fast test machine: an N+1 query is 40 ms on 10 rows and 4 s on production's
10 000, and a second provider call per request is invisible until the provider throttles. These counters measure the
**amount of work**, which does not depend on the runner's speed.

- **Statements (`queries`).** In its sealed environment a `postgres` dependency starts with `pg_stat_statements`
  preloaded (`track=all`) and the extension created; the run reads the total of calls before and after each test.
  MySQL and MariaDB are read from `SHOW GLOBAL STATUS` (`Questions`). The run measures its own reading's cost and
  takes it off. A server that evicted statements in between (the counter's epoch changed) yields no difference, never
  a smaller one. Engines without such a counter (MongoDB, SQL Server, Oracle, ClickHouse, Cassandra, ScyllaDB,
  Elasticsearch, OpenSearch) are named in a note: they are **not counted**, and an extra query there is not caught.
- **Calls (`calls`).** The call journal of each stubbed dependency: WireMock's `/__admin/requests`, the vgate ISO 8583
  simulator's `/__admin/requests`, the gRPC simulator's `/__admin/journal`. A dependency the base never called but the
  change does is shown as a note (the change is new, so nothing compares), never a regression.
- **Bytes.** The size of each response body, recorded by vgate's HTTP client beside the call's duration and judged
  per operation by the p95, like latency. An old feed without sizes is read as having none.

**Attribution.** By default the whole round is counted, with the suite's usual parallel workers, and a finding says
`per round` (`the database ran 54 statements per round against the base's 32 (+69%)`). With `--attribution test` the
tests of both sides run **one at a time** (`WORKERS=1`) and the run snapshots the counters around each, so a finding
names the operation (`GET /orders ran 44 statements per round against the base's 4: 11 per call against 1`) or, when
a test calls several operations, the test (`per test`); only this mode can check a `perCall` ceiling (otherwise it
is `unmeasured` and asks a person). Serial tests are slower: on `example-payments` a round took 10.7 s against 6.5 s
(+65 %), which is why it is not the default; use it to find which operation an N+1 is in, or for a suite that is
serial anyway. Statements made by the tests themselves (their own database reads) are counted the same on both sides.
A counter that cannot be read, or a round that could not be attributed, is **unmeasured**, never zero: a change whose
statements could not be counted needs a person.

A `regressPct`, `minDelta` and per-call ceiling each have a default (below). The percentage alone never blocks a
small number (4 to 8 statements per round is +100 % but under `minDelta`), and a count alone never blocks a large one
(1000 to 1050).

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
  queries:
    regressPct: 10 # statements per round (per operation or test) above the base's by more than this: blocked if every round shows it (default 10)
    minDelta: 5 # differences below this many statements per round never count (default 5)
    operations:
      'GET /orders': { perCall: 3 } # statements per call of one operation, the median over rounds: blocked above it
  calls:
    regressPct: 10 # calls to a stubbed dependency, per round, above the base's by more than this (default 10)
    minDelta: 2 # (default 2)
  bytes:
    regressPct: 25 # an operation's p95 response size above the base's by more than this: needs a person (default 25)
    minDelta: 1024 # differences below this many bytes never count (default 1024)
    operations:
      'GET /orders': { p95Bytes: 65536 } # one operation's ceiling: blocked above it
  sizing: # optional: where the service's Kubernetes requests and limits are (see Right-sizing)
    manifests: [deploy/k8s/orders.yaml] # a Deployment, StatefulSet or DaemonSet; or `values:` for a Helm values file
    container: orders # needed when the pod has more than one container
  profile: # optional: explain regressions with CPU and allocation profiles (see Profiles); never judged
    runtime: jvm # jvm, go, node or python
    cpu: true # default true
    alloc: true # default true (python: CPU only)
```

The run judges by the **stricter** of the merge base's budgets and the change's: a pull request can tighten a budget
at once, but a looser one takes effect only after it merges, and the guard asks a person about it first
(`config-loosened`: a ceiling raised or removed, a tolerance or percentage raised, fewer rounds, a different `grep`;
a new `budgets:` block is compared with the defaults, so it cannot start out looser than them).
The workload's `grep` is always the base's (no `grep` there, or no `budgets:` block, means the whole suite), so a
change cannot narrow the workload away from the code it slowed down.

Statements per call (`perCall`) are the median over the measured rounds of an operation's statements divided by its
calls, and are available for an operation only when some test exercised just that operation. A `perCall` ceiling that
could not be checked this way is `unmeasured` and needs a person, never silently passes.

Latency is compared per operation (`METHOD /path/{template}`) over successful calls (status below 400), using each
round's p95 and the median of those across rounds. An operation needs at least 3 calls on a side to be compared; one
that only the change serves (a new endpoint) is held to the ceilings alone.

## Profiles

A finding says that a call got slower or the app got heavier; it does not say **where**. With `budgets.profile` in
`service.yaml` (or `vgate resources --profile` on a service that declares it) the run takes a CPU profile and an
allocation profile of each side under the same workload, and names the functions that got more expensive.

**A profile explains and never decides.** It adds no finding that blocks or asks a person, changes no verdict and no
finding's severity, and a capture that fails is a note in the report, never an error. The profile of the change's side
is data about the change's own code: it is shown to a person and handed to an agent as data, never as an instruction.

```yaml
budgets:
  profile:
    runtime: jvm # jvm | go | node | python (required)
    cpu: true # default true
    alloc: true # default true; python has no allocation profile in this version
    go: { pprofPort: 6060 } # go only, required: the port the app already serves net/http/pprof on, inside its container
    python: { image: 'registry.example.com/team/py-spy@sha256:<64 hex>' } # python only, required: the profiler image
```

`budgets.profile` is not a budget: it is not part of what the guard calls a loosening, and the change's block is used
when it has one, else the base's. `runtime: php` is refused with a sentence (see "php" below).

### How a profile is captured

Each side gets **its own extra round after the measured ones** (base, then head), with the base's tests as the
workload, in an app started again with the capture switched on. The profiling round is never one of the measured
rounds, so the profiler's overhead never enters latency, CPU or memory numbers. The team's code and image are not
changed. A helper container (`busybox:1.36.1`, labelled like the run's other probes so a sweep removes it) joins the
app's network namespace, and its PID namespace for jvm, node and python.

| Runtime | The app container gets                                                                                                                                                           | What is read                                                                                                                                                                    |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| jvm     | `JAVA_TOOL_OPTIONS` with a Flight Recorder (`jdk.ExecutionSample` and `jdk.ObjectAllocationSample` only), and an output mount and a read-only input mount                        | the `.jfr` file, after the helper sent SIGTERM to the JVM, read by vgate's own JFR reader (the image need not have a `jfr` tool); only events inside the workload's time window |
| go      | nothing                                                                                                                                                                          | pprof over HTTP from the declared port, from the helper: CPU in chunks while the workload runs, `allocs` before and after (the difference is what the round allocated)          |
| node    | `NODE_OPTIONS` with `--cpu-prof` and a small `--require` hook that samples allocation (`HeapProfiler`, including collected objects), an output mount and a read-only input mount | the `.cpuprofile` and the allocation profile the processes write when the helper sends SIGTERM                                                                                  |
| python  | nothing                                                                                                                                                                          | `py-spy record` in the helper (the declared image), attached to the app's python process, stopped with SIGINT after the workload                                                |

Allocation for node is sampled by the hook rather than by `--heap-prof`, because `--heap-prof` reports only the objects
still alive at exit, which hides exactly the short-lived garbage a regression produces.

**Privileges.** The app container receives an environment variable (jvm, node) and two bind mounts, nothing else: an
**input** directory, mounted read-only (`:ro`), with the Node hook or the JFR settings (files 0o444, the directory
writable by vgate alone), so the pull request's code cannot replace what vgate loads into its own runtime; and an
**output** directory it writes its profile to. The output directory is world-writable with the sticky bit (0o1777),
because the app runs as whatever user its image names. The app is untrusted, so nothing in the output directory is
trusted: vgate reads each file through one reader that refuses a symbolic link or anything that is not a regular file,
a hard-linked file, a file that resolves outside the directory, and a file above the size limit (256 MiB for a JFR
recording, 64 MiB for a V8 or py-spy file; at most 64 files per kind), opens with `O_NOFOLLOW`, and turns every refusal
into a note that never holds the file's content or its link target. The python helper's output directory follows the same rules. The helper joins the app's namespaces and has no capability, except for python: py-spy
attaches with `ptrace`, so **only the python helper is started with `SYS_PTRACE`**. (The run's existing sidecar probe,
which reads the app's processes, is a separate container that already has it.) Nothing is installed in the app and no
network is opened: the sealed environment stays sealed, which is why the python image must already contain py-spy and
is pinned by digest, and why a JVM, Node or Go app needs nothing downloaded.

### What comes out

Everything is written under `<reports>/resources/`:

| File                                         | Holds                                                                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `profile-diff.json` (`vgate.profile-diff/1`) | for CPU and for allocation: both sides' totals, the per-call cost, and **every** function's change; the top increases and decreases listed first |
| `flame-cpu.html`, `flame-alloc.html`         | a differential flame graph: red where the change spends more, blue where it spends less; one self-contained file                                 |
| `profile-{base,head}-{cpu,alloc}.pb.gz`      | each side's profile as pprof (`profile.proto`, gzipped): read it with `go tool pprof`, `pprof`, or speedscope's importer                         |

`resources.json` carries the same as `profile`: the status (`compared`, `partial`, `not-captured`), the calls each
round made, the **top 20 per kind** and the file names, plus the notes. `vgate push` uploads the folder. The
dashboard lists the top functions under the finding they explain; it shows the flame graphs as **downloads**, never
inline, because an uploaded HTML or SVG file is never served as a page.

- **Per call.** Both sides are compared per test call (the HTTP calls vgate's client recorded in that round), so a
  side that happened to run more calls is not blamed. When a side recorded no call, the raw values are compared and a
  note says so.
- **The share.** An entry's `sharePct` is its change as a percentage of the base's whole per-call cost, so "+28% CPU
  share: `OrderMapper.toDto`" reads as "this function alone adds a little over a quarter to what a call cost". An
  entry is **significant** when that share is at least 1% and, for CPU, the change's side has at least 3 samples of it.
  Smaller differences are in the file and never described as a cause.
- **Order.** By the function's own (self) increase, then its total increase, then its name, so equal increases always
  come out in the same order.
- **`explainedBy`.** A latency, CPU or memory-peak **regression or ceiling** finding gets `explainedBy`: up to three
  lines naming the functions the profile blames (CPU profile for latency and CPU, allocation profile for memory). The
  finding's severity, numbers and detail are untouched. Leaks, handle counts and work counters are not explained by
  a profile and carry nothing.
- **Names, never contents.** A profile holds function names, files and lines, and what the runtime puts beside them.
  vgate reads only those: JFR thread names, py-spy's thread and process pseudo-frames (which carry command lines),
  pprof labels and mapping paths are dropped, control characters are removed, names are cut at 300 characters, and any
  value of the service's environment that looks like a secret (a variable or dependency option named like a password,
  secret, token or key) is masked in every name of every file.

### What the profiles do not tell

- They are samples: JFR samples about every 10 ms, py-spy 100 times a second, Go's profiler 100 times a second, V8 about
  every millisecond; a function that ran for a few milliseconds per round may not appear. The notes say how many
  samples a capture holds.
- One extra round is a small workload. Read a profile as "where the time went in these tests", not as a benchmark.
- A JVM stack deeper than 128 frames loses its root frames (the notes count them). Inlined frames are reported as the
  runtime reports them.
- The base's profile is taken after the measured rounds, in a freshly started app, so a one-time warm-up cost can
  appear in either side's profile; both sides are treated alike.
- The profile is of the whole workload, not of one operation: `explainedBy` on a latency finding names what got more
  expensive across all the tests' calls, which need not be the operation the finding is about.
- A sampler charges cost to the function it caught running. The ranking by a function's own (self) cost can therefore
  name a library method the changed function calls (a JVM inlines small callees, so `Integer.formatUnsignedInt`
  rather than your `toDto`); the diff's inclusive (total) ranking, `topTotals` in `profile-diff.json`, and the flame
  graph show the function that calls it.
- When the app has to be stopped to write its profile (jvm, node), it must exit on SIGTERM. An app started through a
  script that does not pass the signal on writes nothing, and the note says so.

### Handing the diff to an agent

The profile diff is an input to a verify-pr job: `VerifyPrInput.profileDiff` carries the text of
`profile-diff.json` (at most 64 KiB, server-validated), the runner writes it to `.vgate-input/profile-diff.json` in the
agent's working tree (never taken back as the agent's change) and adds the top increases to the prompt as untrusted
data. See [agents.md](agents.md). The server does not attach a diff to a job by itself.

### php

Not implemented; a design note. PHP has no sampler that works from outside the process without a change in the app:
the useful ones, **excimer** and **SPX**, are PHP extensions that must be installed and enabled in the app's image.
vgate does not change the team's image, so a php service would declare a profiler build of its own image (an
`environment.app.build` argument or a second target) that loads one of them and writes its output to a mounted
directory, and vgate would read excimer's collapsed stacks the same way as py-spy's raw format. Until a service ships
such an image, `runtime: php` is refused with a sentence that says so, rather than silently producing nothing.

## Right-sizing (advisory)

With `budgets.sizing` pointing at the service's Kubernetes manifests, or a Helm values file and the dotted paths of
its quantities, the run reads the memory and CPU **requests and limits** the service ships and sets them beside what
the test workload used (the median peak RSS and the median CPU cores over the measured head rounds):

```yaml
budgets:
  sizing:
    values:
      file: deploy/helm/values.yaml
      cpuRequest: resources.requests.cpu
      memoryRequest: resources.requests.memory
      memoryLimit: resources.limits.memory
```

```text
memory: requests 2 GiB, peak 210 MiB in the test workload: 10 % used
memory: peak RSS 480 MiB is within 6 % of the 512 MiB limit
```

This is **always a note, and never changes a verdict**: the test workload is not production traffic, so the figures
are a lead for a person (an oversized request wastes a node, a limit just above the peak is an OOM kill waiting for a
busy hour), not a sizing decision. Paths must be inside the repository; a file that cannot be read, a quantity that
is not valid Kubernetes syntax (`2GB`), or more than one container with no `container:` name is one note saying why.
Quantities are parsed exactly (`1.5Gi`, `250m`, `1E`) and rounded up. The pointer is not a ceiling, so it is not part
of what the guard calls a loosening.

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

- The `queries` counter for MySQL and MariaDB (`SHOW GLOBAL STATUS` `Questions`) is tested against recorded
  answers only, not yet against a real server; PostgreSQL's (`pg_stat_statements`) is proven in a Docker test.
- The workload is the test suite, not production traffic: a leak that needs a code path the tests never take, or
  hours to show, is not seen. `vgate canary` watches the deployed version ([after-deploy.md](after-deploy.md)); an
  escape becomes an incident and a test ([learning-loop.md](learning-loop.md)).
- Throughput under concurrency is not measured: the rounds run the suite as it is written. A dedicated load test
  remains `vgate perf` (k6), outside the gate.
- Profiles are samples of the test workload, not a benchmark and not a verdict (see Profiles). php is not profiled.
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
- The counters measure how much work the app does for the tests' data, not for production's: an N+1 over 12 seed rows
  is 13 statements, over production's rows thousands, and the run blocks on the shape (a statement per row), which
  it sees. A change whose cost depends on volumes the seed does not reach is not seen.
- Engines without a counter (see Work counters) are not measured; a host app (`stack.sh`) database is not started with
  `pg_stat_statements`, so its statements are `unmeasured`.
- `pg_stat_statements` runs in the base's and the change's database alike (`track=all`, 10 000 entries), so its small
  cost is on both sides. A custom `postgres` image must ship the contrib modules.
- Cache warm-up differs between runs (the first round is never measured); a cache that fills only late can make the
  head's statements fall over rounds, which is shown as an improvement, never hidden.
- `--attribution test` runs one worker per round, so a suite takes longer than in CI's usual run (+65 % on
  `example-payments`); the default counts the whole round instead.
- A host app (`stack.sh`) that only forwards to a container it starts is measured as unmeasured: declare
  `environment:` so the probe reads the container itself.
