# Hooks and author claims

A gate nobody runs proves nothing. vgate already projects a skill that tells an agent to run the gate, and CI already
judges the result. Neither reaches the moment an agent decides it is done. The enforcement plane closes that gap:
`vgate hook` answers a harness at its own lifecycle points, and a signed author claim records which environment wrote
the evidence and which tree it ran on.

```bash
vgate hook --event <session-start|pre-write|pre-commit|post-tool|stop> [--harness <id>]
vgate hooks install|status|uninstall [--harness <id>] [--dry-run] [--allow-unverified]
```

`vgate hook` is the runtime entry point: a harness invokes it, it reads the harness's payload on stdin, decides allow or
deny, and answers in the harness's own protocol. `vgate hooks` writes, reports and removes the configuration that makes
a harness call it.

Before any of the tables below: **the agent's own runtime hosts these hooks, so an agent can remove or bypass them.**
They exist to give fast feedback and to stop work that is about to be thrown away. They are not the trust boundary, and
nothing on this page should be read as one — the next section says where the boundary actually is.

## Hooks are not the security boundary

The hook config is a file in the workspace the agent can edit. The agent can uninstall it, start a harness with hooks
disabled, or call the binary underneath the tool it was told to use. A determined agent does not run the hook and file
the evidence anyway.

What hooks buy is narrower than the word "enforcement" suggests: the agent gets a verdict, and the exact command that
produces one, at the moment it can still act on it, and work that would be thrown away is stopped early. An agent that
bypasses them has not weakened the decision. It has only wasted its own time, because the merge decision is made
server-side, from signed evidence, by a judge installed outside the repository, reading policy from trunk
([project-layout.md](project-layout.md), [ci.md](ci.md)). A pull request with no gate evidence is `blocked` whether or
not a hook ever ran ([pr-verification.md](pr-verification.md)).

The author claim is tamper-**evident**, not tamper-proof. Its hash chain, its signature and its tree binding make a
later edit detectable; they do not stop an agent with filesystem access from deleting the claim, and a claim that is
missing is treated as authorship unknown, never as authorship proven. CI re-derives the tree fingerprint and the
patch-id itself, so a forged claim cannot describe a tree the work did not run on.

## Configuration

`vgate.yaml` grows an optional `hooks:` block. Both keys have the defaults shown, so a project that writes neither
behaves as if the block were present with these values:

```yaml
hooks:
  requireClaim: false # a verified author claim is not required to reach `merge`
  failClosed: true # when vgate cannot decide, deny
```

| Key            | Default | Meaning                                                                                                                  | Flip it and                                                                                                                           |
| -------------- | ------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `requireClaim` | `false` | Whether `vgate decide` needs a verified `vgate.claim/1` to name the author, read from the merge base like the policy     | `true`: a missing or unverifiable claim makes the decision `needs-approval`; it never makes it `blocked`                              |
| `failClosed`   | `true`  | What a hook does when it cannot answer at all: an unreadable payload, a probe that throws, a runtime that will not start | `false`: the hook allows and records the skip with its risk, so a broken vgate install stops blocking agents instead of stopping work |

`failClosed: false` is a deliberate concession to availability: the hook stops being a gate and becomes a log line. On
a machine where vgate is expected to work, leave it at `true`. Neither key is a security setting — the decision reads
evidence in CI, not this block — so changing either one is a reviewed change to a judge's file.

## The five events

| Event           | When the harness calls it                             | What vgate does                                                                                 | Answer     |
| --------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------- |
| `session-start` | once, when a session begins                           | appends the session's first trail row and writes the claim for this tree                        | allow      |
| `pre-write`     | before a file write or edit the harness can intercept | allows only when a passing, complete verdict covers this commit and this working tree           | allow/deny |
| `pre-commit`    | before git records a commit                           | the same check, at the last moment before the change is recorded                                | allow/deny |
| `post-tool`     | after each tool call the harness reports              | appends a trail row and refreshes the claim                                                     | allow      |
| `stop`          | when the agent claims the work is done                | denies a working tree with changes no passing verdict covers; a clean tree has nothing to prove | allow/deny |

**`session-start`** writes the first row of `.vgate/trail.jsonl` and detects the author from the environment the hook
runs in: the harness's own variables name the harness, the vendor family and, when they are set, the model and the
session, and `detected.evidence` keeps every variable the answer rests on, with its value. Detection never reads a flag,
so it records what the environment shows rather than what a caller asserts. It never denies; an environment with none
of those variables yields `harness: "unknown"` with empty evidence, which is what authorship unknown looks like later.

**`pre-write` and `pre-commit`** ask one question: does a verdict cover this tree as it is now? The verdict has to have
passed, have to be a whole run rather than a `--steps` subset, and have to name this commit and this working-tree
fingerprint — anything older answers a different question. When there is none, the hook denies and puts the fix in the
harness's own channel:

```
vgate: no verdict in reports: the gate has not run for this tree
run: vgate gate --service api
```

The second line names a service from the project, already filled in, so an agent that can run one command is not
failed for guessing which one. The check is about the tree, not the diff: vgate does not try to work out which files
matter, because a tree with no passing verdict on it is a tree nobody has checked.

**`post-tool`** appends one row to the trail — the event, the tool, the command or paths it touched, the time, and the
digest of the row before it — and rewrites the claim over the new trail. It always allows. The trail is excluded from
the fingerprint the verdict is bound to, so recording a tool call never makes a passing verdict stale.

**`stop`** is the one an agent must not skip. When the working tree has changes that no passing verdict covers, it
denies and names the gate command; when the tree is clean there is nothing to prove and it allows. A run that skipped
steps also has to say so, with the step, the reason and the risk, and that record is what a reviewer checks against the
trail; silent skips are what the skill's skip-logging discipline forbids
([vgate-verify](../skills/vgate-verify/SKILL.md)).

## `vgate hook`

```bash
harness | vgate hook --event <event> [--harness <id>]
```

The payload arrives on stdin as the harness sends it and is normalized into one request: the event, the resolved
harness, the session id, the working directory, the tool name, the command, and the paths the harness reports. vgate
then answers in the harness's own protocol, so the harness needs no vgate awareness beyond running a command.
`--harness` names the harness explicitly; without it the environment identifies it, and an environment that identifies
nothing is `unknown` rather than a guess. A hook never prompts, never starts a stack and never runs the gate: it
answers from evidence that is already on disk and names the command that produces some.

| Exit code | Meaning                                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------------------------- |
| 0         | allow                                                                                                                 |
| 1         | deny; the reason names what is missing and the command that fixes it                                                  |
| 2         | deny, for `claude` and `cursor`, whose hook protocol treats 2 as "block"; for them 1 is a non-fatal error they ignore |
| 2         | usage, for every harness: a missing or unknown `--event`, an unknown flag, or no `vgate.yaml` to run in               |
| 3         | not ready: the hook could not reach an answer at all (a runtime problem vgate did not classify)                       |

The double meaning of 2 is the harness's protocol, not vgate's preference: a deny has to use the code that stops the
turn. Read the decision from `--json` (`ok`, `exitCode`, `data.decision`) when a script has to tell them apart. Under
`failClosed: true` a not-ready answer reads as a deny; under `false` it reads as an allow and the skip is recorded.

## `vgate hooks`

```bash
vgate hooks install|status|uninstall [--harness <id>] [--dry-run] [--allow-unverified]
```

| Subcommand  | Does                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| `install`   | writes or merges the harness's hook config so it calls `vgate hook` at the events that harness supports |
| `status`    | reports each adapter's install state, `transport`, `enforcement` level and `verified` flag              |
| `uninstall` | removes the entries whose command mentions `vgate hook`, and nothing else                               |

| Flag                 | Applies to         | Meaning                                                                                                                   |
| -------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `--harness <id>`     | all three          | one harness; `install` and `uninstall` default to the harness detected in the environment, `status` reports every adapter |
| `--dry-run`          | `install`          | print every file it would write, and any instructions, without touching anything                                          |
| `--allow-unverified` | `install`          | write the config of an adapter whose format is unverified, accepting that vgate is guessing at it                         |
| `--json`             | all three (global) | one envelope: the plan, each file `written` or `unchanged`, and the `instructions` when there are some                    |

Install merges; it never clobbers. Existing user hooks and keys vgate does not know survive, and running it again is a
no-op — the same file with the same entries reports as `unchanged`. Uninstall recognises vgate's entries by their shape
(a `hook` subcommand carrying one of vgate's own `--event` names), so it removes them and leaves a user's own hooks
exactly where they were.

Every installed command is a fixed invocation that names both the harness and the event:

```
/opt/vgate/bin/vgate hook --harness claude --event pre-commit
```

Both names are written by the installer rather than detected later, for two reasons. The event is what the hook is
for: a command handed no event cannot decide what to check. The harness is what picks the exit code, and a wrong exit
code is a silent failure — Claude Code blocks a tool call on `2` and treats `1` as a non-fatal error it carries on
through, so a hook that guessed the wrong harness would deny and be ignored. Detection still runs and still fills the
claim's `detected` block, so a disagreement between the pinned harness and the environment is recorded rather than
resolved in either direction. A binary that moves needs `vgate hooks install` again: the path is in the command, which
is what makes the mistake visible.

An adapter whose config format has not been verified does not write files. It prints the manual `instructions` — the
exact JSON or plugin module to paste and where it goes — because a config file vgate guessed wrong is a hook that
silently never runs, which is worse than no hook at all. `--allow-unverified` overrides that for someone who has read
the instructions and wants the file written.

| Exit code | Meaning                                                                                       |
| --------- | --------------------------------------------------------------------------------------------- |
| 0         | installed, already installed, reported, or removed; `next` names anything left to do by hand  |
| 2         | an unknown harness id, a subcommand or flag vgate does not know, or no `vgate.yaml` to run in |
| 3         | not ready: a config file vgate could not merge, or a write that failed; nothing was written   |

## Harnesses and enforcement levels

Every harness gets one level. It says what the agent is actually held to, from the same vgate, in the same repository:

| Level       | The harness gets                | What it means for a team                                                              |
| ----------- | ------------------------------- | ------------------------------------------------------------------------------------- |
| `full`      | hooks + MCP + claims            | the agent can be stopped before it finishes, and what it reports is recorded          |
| `gate-only` | MCP and CI, no hooks            | the gate runs and still decides; only the in-session "you may not proceed" is missing |
| `advisory`  | projected `vgate-*` skills only | the agent is told what to do; whether it did it shows up in CI, not in the harness    |

`gate-only` is not a downgrade of the verdict. The gate, the guard and `vgate decide` behave exactly as they do
everywhere: failing evidence still blocks and weakened expectations still need a person. What a `gate-only` harness
lacks is the mid-turn refusal — the agent is never stopped while it can still fix the problem, so it costs a CI round
instead of a command. Cap autonomy accordingly: a `gate-only` harness belongs a rung lower on the ladder than a `full`
one, because the only thing between it and a wrong merge is a person waiting on CI
([architecture-agentic-factory.md](architecture-agentic-factory.md)).

| Harness          | id         | Transport                                                                                                                                                                                     | Enforcement | Verified         |
| ---------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ---------------- |
| Claude Code      | `claude`   | command hook, `settings.json` `hooks.<event>` = `[{ matcher?, hooks: [{ type: 'command', command }] }]`                                                                                       | `full`      | yes              |
| Codex            | `codex`    | command hook, `.codex/hooks.json`, same grouped shape                                                                                                                                         | `full`      | yes              |
| Cursor           | `cursor`   | command hook, `.cursor/hooks.json`, flat `{ command, matcher? }` entries (not the grouped shape)                                                                                              | `full`      | yes              |
| DeepSeek Harness | `dsh`      | plugin: a generated ESM module on `ctx.on('tools/pre-execute', …)` answering `{ kind: 'deny', reason }` or `next()`, mounted from the profile patch by an `insert:` row and a profile restart | `full`      | yes (plugin API) |
| OpenCode         | `opencode` | plugin API only; it has no command hook                                                                                                                                                       | `gate-only` | no               |
| pi               | `pi`       | none: `pi.on(...)` is observable-only and cannot block a tool call                                                                                                                            | `gate-only` | no               |
| OMP              | `omp`      | none found                                                                                                                                                                                    | `gate-only` | no               |
| Antigravity      | `agy`      | none found                                                                                                                                                                                    | `gate-only` | no               |
| GrokBot          | `grokbot`  | none found                                                                                                                                                                                    | `advisory`  | no               |

Session events (`session-start`, `stop`) omit the matcher in a command hook; tool events take a tool name or `*`.
`verified` means the config format was exercised against that harness's real loader; for `dsh` the second flag is
`pluginApiVerified`, because what was exercised is the plugin API rather than a config file. An adapter without the
flag prints instructions instead of writing files.

Each adapter also wires only the events its surface can express: `claude`, `codex` and `cursor` cover all five, `dsh`
gates `pre-write` and `pre-commit` only, and the four remaining adapters wire nothing. The trail and the claim are
therefore as complete as the events a harness lets vgate see — not more.

**Codex needs one more step than the file write, and an installer that skips it is a silent no-op.** Codex gates hooks
it did not install itself: with `allow_managed_hooks_only` set, and a per-hook `enabled` / `trusted_hash` deciding
whether a given entry runs, a hook merged into `.codex/hooks.json` may never fire until the user trusts it. `vgate hooks
status` would then report the harness as installed while nothing is enforced. After installing on Codex, confirm the
hook actually fires — one `session-start` row in `.vgate/trail.jsonl` is enough — before believing the level.

`vgate hooks status --json` is the authority. It reports, for this checkout, each adapter's install `status`,
`transport`, `enforcement` and `verified`, so trust it over this table and re-check the table when adapters change.

## Author claims

A claim is one signed JSON artifact per commit that says which environment produced that commit's evidence, and what it
did to get there. It answers the question a decision cannot otherwise answer — who wrote this change — which is what
cross-vendor separation of powers needs. The verifier is only independent when its model family differs from the
author's ([pr-verification.md](pr-verification.md)); without a claim, there is no author to compare against.

```json
{
  "schema": "vgate.claim/1",
  "at": "2026-01-14T09:12:03.114Z",
  "detected": {
    "harness": "claude",
    "family": "anthropic",
    "model": "<model the environment names>",
    "sessionId": "<session the environment exposes>",
    "evidence": { "CLAUDE_SESSION_ID": "<value>", "ANTHROPIC_MODEL": "<value>" }
  },
  "declared": { "harness": "claude" },
  "tree": { "headSha": "<commit>", "fingerprint": "<sha256 of the tree>" },
  "trail": { "events": 128, "digest": "<sha256 over every row>", "firstAt": "<ts>", "lastAt": "<ts>" },
  "signature": {
    "schema": "vgate.signature/1",
    "algorithm": "hmac-sha256",
    "keyId": "author-claim",
    "signedAt": "<ts>",
    "digest": "<the signature over the canonical claim body>"
  }
}
```

- **`detected`** is read from the environment the hook runs in — the harness's own variables name the harness, the
  vendor family and, when they are set, the model and the session. `evidence` keeps every variable the answer rests on,
  with its value, so a reviewer audits the detection instead of trusting the name. An environment with none of those
  variables yields `harness: "unknown"` and empty `evidence`, which is what authorship unknown looks like in the
  artifact.
- **`declared`** is the harness the request resolved to — from `--harness`, or from detection when the flag is absent.
  It attests nothing by itself; it sits beside `detected` so that a disagreement between the two stays visible, and it
  is absent when neither one produced a harness.
- **`tree`** binds the claim to a commit and to a fingerprint of the working tree, so a claim cannot be moved onto a
  different tree. Outside git `headSha` is `null`, and the claim names the tree `no-git` rather than pretending to a
  commit.
- **`trail`** summarizes `.vgate/trail.jsonl`: the row count, one sha256 over every row as `digest`, and the window they
  span. Each row also carries the digest of the row before it, so an edited, deleted or reordered row fails
  verification against the chain, not just against the summary.
- **`signature`** is a `vgate.signature/1` envelope over the canonical claim body: the same mechanism as verdict
  evidence, signed with `VGATE_SIGNING_KEY` or `VGATE_SIGNING_PRIVATE_KEY`. The algorithm is derived from the key at
  verification time, never read from the claim, and a claim with no signature is rejected. Key material on the same
  machine is available to anything on that machine, so the signature proves which environment produced the claim, not
  who was at the keyboard.

**Where it is written.** `reports/author-claim-<head sha>.json`, in the evidence directory (`reportsDir`), named for the
commit it describes and beside `verdict.json`. One file per commit, written whole on each `session-start` and
`post-tool`: the newest session on a commit is the one on record, and nothing about it is edited in place. It does not
replace a verdict — a claim without one describes a session that proved nothing.

**How it is verified.** `vgate decide` verifies the signature against the verification key
(`VGATE_SIGNING_PUBLIC_KEY`, else `VGATE_SIGNING_KEY`) and fails closed on anything short of a whole, signed claim: no
signature, a signature that does not verify, a body edited after signing, a file that is not a `vgate.claim/1` at all,
a claim naming another commit, and a claim naming another tree all read as **absent**, with the reason it was ignored
recorded in the decision's `evidence.ignored`. Signing happens only when a key is set, so an environment without one
writes a claim that will not verify — absent, not trusted. CI does not take the claim's word for the fingerprint or the
patch; it re-derives both, so a claim describing a tree the work never touched is unverifiable rather than
authoritative. The verdict and guard evidence remain the proof that the change works; the claim only says which
environment made it and what it did.

**What a verified claim adds.** Besides naming the author, a verified claim lets `vgate decide` check separation of
powers against the families the verifier lanes recorded: a lane in the author's own family, a lane that records no
family, and a verifier report naming a different author than the claim all ask a person to confirm the verification is
independent. That happens whenever a claim verifies, whether or not `requireClaim` is set — the setting governs what a
_missing_ claim does, not what a present one is worth. The decision comment shows it as an `**Author (attested)**` line
with the harness, family, model and session.

**What `requireClaim` changes.** With the default `false`, a missing claim is noted and nothing else: the decision is
what the evidence says. With `true`, any of the absences above is **authorship unknown**, and the decision is
`needs-approval` with that as the reason. It is never `blocked`: the code and its evidence may be perfectly fine, and
what a person is asked is the one thing vgate cannot establish — who wrote it, and whether the verifier really came
from another family.

The value is read from the merge base, like the policy and for the same reason: a pull request that sets
`hooks.requireClaim: false` in its own `vgate.yaml` cannot switch the check off for itself. Only trunk decides.

## In CI

The decision does not run hooks; CI reads the claim as evidence, exactly as it reads a verdict ([ci.md](ci.md)).

- The claim is an evidence file like any other: `reports/author-claim-<head sha>.json` beside `verdict.json`, named for
  the commit it describes. `vgate decide --evidence <dir>` reads it there and verifies it as it verifies a signed
  verdict.
- It is evidence, so it travels the way evidence travels — uploaded by the job that produced it, not committed. The
  evidence directory is gitignored and each CI job clears it before running, so a claim reaches the decision only when
  the authoring run's evidence directory is carried to it. A claim nobody uploaded is simply absent.
- The reviewer sees the harness and vendor family detected at session start, whether the signature verified, how many
  rows the trail holds and over what window, and the steps recorded as skipped with their risk. That is the part of a
  review nobody could reconstruct from the diff.
- A claim from another commit, from another tree, or with a signature that does not verify reads as absent. On
  `requireClaim: true` that is `needs-approval`; on `false` it is a note in the decision, and the missing evidence — a
  gate that did not run — is what blocks.

## Limits

- **The trail is what the harness reports.** `post-tool` records the tool calls the harness announces. A script that
  writes twenty files inside one `bash` call is one row; a tool the harness does not report is no row at all. There is
  no kernel-level record, no syscall interposition and no filesystem journal behind this.
- **The write guard has doors.** http2, a raw socket, a child process (`curl`), or a driver a test opens itself stays
  outside vgate's write guard, as [after-deploy.md](after-deploy.md) already says of smoke runs. The hook path narrows
  nothing there.
- **A claim proves an environment, not a person.** It says the evidence was produced by a process holding the signing
  key, on a tree with that fingerprint, with that trail behind it. The harness, family and model are read from
  environment variables that process could have set; vgate records them verbatim as `detected` and cannot tell whether
  the binary behind `CLAUDE_*` really is Claude Code. A person is not identified at all.
- **Freshness is a time-and-tree judgement.** A verdict made after the last write covers the tree; one made before it
  does not. A change that rewrites files without vgate noticing — an ignored path, a generated file, an editor buffer —
  is not something the hook can see.
- **`requireClaim: true` meets its own plumbing.** The claim is an evidence file, so a project that turns the setting on
  before its runs carry the evidence directory needs a person on every change. That is the correct reading, and a setup
  step worth watching for rather than discovering in a blocked queue.
- **An unverified write is worse than no hook.** A config vgate guessed wrong does not fail loudly: the harness never
  calls vgate, `status` still says installed, and every session afterwards is silently unenforced.

## What is verified, and what is not

- The four `full` adapters are `verified`: their config shape was exercised against the real loader, and the Codex
  caveat above is part of what "installed" means there.
- `gate-only` and `advisory` are statements about the harness, not about vgate's willingness: OpenCode exposes only a
  plugin API, pi's extension API is observable-only, and no hook surface was found for OMP, Antigravity or GrokBot.
  Their projects still get the gate, the guard, the decision and the projected skills.
- Verified is a claim about the config format, not about every event firing in every harness build. Confirm the first
  `session-start` row in your own `.vgate/trail.jsonl` before treating a level as active, and treat this page as the
  contract the adapters are held to rather than a report of what has run.
