# Trusting agent work without trusting the agent

A coding agent writes a change, and a green check appears. Why should anyone believe it? This page is what vgate gives a
person who must decide without taking the agent's word, and without taking the word of whoever runs the vgate server
either. There are three parts, and each can be used alone:

1. **Anchor the audit log outside the server**, so the people who run the server cannot quietly rewrite or shorten its
   history.
2. **Check one run's evidence yourself**, from the bytes and the signatures, on your own machine.
3. **Read a trust receipt** for a change: one page that says who wrote it, who checked it, how, and what was recorded,
   in plain language, in Bahasa Indonesia or English.

## What to trust

| Who or what                         | How far                                                                                                                                                                                                                                                                           |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The agent                           | Not at all. What it writes about itself (its notes, its claimed family and model unless `vgate decide` attested them, a "pass" it reports) is shown as the agent's own words. An agent's pass never clears anything on its own: a runner re-runs its tests and signs what it saw. |
| The runner's machine and its key    | Entirely, for the evidence it signed. A signature proves these bytes came from the holder of that key and were not changed since. It does not prove the machine was honest: code in a test container can forge its own results (see Limits).                                      |
| The server's administrators         | Less than before. They can still delay, hide or refuse evidence, but once the audit head is anchored elsewhere they cannot edit, remove or reorder entries below that anchor without `vgate audit verify` saying so.                                                              |
| The accepted criteria and the tests | They are the definition of "correct". If a person accepted a weak criterion, a green run proves only that. The guard shows each weakened test and who approved it, and the receipt lists them.                                                                                    |

## 1. Anchoring the audit log

Every sign-off, role change, runner enrolment and upload is an entry in an append-only, hash-chained log
(`GET /audit/verify` recomputes it). A chain proves nothing was edited in the middle. It cannot prove that the newest
entries were not cut off, or that the whole chain was not rebuilt, by someone with the database. An anchor closes that:
a copy of the head (its sequence number and hash) kept where the server's administrators cannot reach it.

### Who runs it, and where

Run `vgate audit anchor` on a schedule (daily is enough) from a CI the server's administrators do not control, and
commit what it writes to a repository they cannot rewrite. That separation is the whole point: an anchor kept on the
server's own disk proves nothing.

An instance admin makes the token the job uses (it is shown once, only its hash is kept; the call is audited as
`audit_token.created`):

```bash
curl -fsS -X POST "$VGATE_SERVER/api/v1/audit/tokens" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"anchor job","expiresInDays":90}'
```

An audit token (`vga_...`) reaches only the audit chain (`GET /audit/head`, `/audit/verify`, `/audit/entries`,
`/audit/anchors`) and reports an anchor back (`POST /audit/anchors`); every other request is a 403. Revoke it with
`DELETE /audit/tokens/{id}`. The CLI reads it from `VGATE_AUDIT_TOKEN`.

An audit token is instance-wide: recomputing the chain needs every entry, so its holder reads the audit entries of
every project on the server, including who acted (names) and what they acted on. Issue it only to a job or person
you would let read the whole audit log, give it a short expiry, and revoke it when the job moves.

```bash
export VGATE_AUDIT_TOKEN=vga_...
vgate audit anchor --server https://vgate.example.com --out anchors/ --report --location "git: acme/anchors"
git -C anchors add . && git -C anchors commit -m "anchor" && git -C anchors push   # your job; vgate never pushes
```

`anchor` first checks the chain from the previous anchor (from the genesis the first time) and refuses to write an
anchor over a broken chain. It writes `audit-anchor-<12-digit seq>.json` (`vgate.audit-anchor/1`: `server`, `seq`,
`hash`, `at`) and never overwrites one. `--report` tells the server which head was anchored (`POST /audit/anchors`,
audited as `audit.anchor_reported`), so receipts can show it. The server's note is a convenience: nothing relies on it.

### A time you do not have to take on trust: RFC 3161

`--tsa <url>` sends the SHA-256 of the anchor file to an RFC 3161 time-stamp authority and keeps its answer beside the
anchor (`.tsr`, and the request `.tsq`, which holds the nonce). vgate checks the response status, that the stamped
imprint is the anchor's hash, the nonce, the signer's certificate and signature, and, with `--tsa-ca <pem>` (the CA
file you chose to trust), the certificate chain to that CA. Then the anchor carries a date the server's operators
cannot have back-dated. vgate does not check revocation (no CRL, no OCSP): a TSA certificate revoked after signing
still verifies. The parser is exercised on recorded fixtures only (`cli/fixtures/rfc3161/`, made with a local OpenSSL
TSA and CA); the tests never call a time-stamp authority.

### Verifying

```bash
vgate audit verify --server https://vgate.example.com --anchors anchors/ [--tsa-ca tsa-ca.pem]
```

`verify` recomputes every entry hash itself from `GET /audit/entries`, never trusting the server's own
`/audit/verify`, and requires each anchor to be an entry of that chain with the hash the anchor holds. Exit 1 names
what it found: an entry edited or removed (the first entry that does not link), a chain truncated below an anchor, a
rewritten chain (an anchor's hash is not in it), or the wrong server (the anchor's `server` differs). Exit 3 when the
token is missing or the server cannot be reached; exit 2 without `--server` (or `VGATE_SERVER`). A chain longer than the newest anchor is fine: it is just newer.

## 2. Checking one run's evidence yourself

```bash
export VGATE_READ_TOKEN=vgr_...      # a read token of the project (an `auditor` token is enough)
vgate evidence verify <run-id> --server https://vgate.example.com --keys keys.json
```

It downloads the run's bundle (`GET /runs/{id}/bundle`) and prints one line per check, each `verified`, `failed` or
`not verifiable`:

- every file against the manifest's SHA-256 and size;
- the runner's Ed25519 signature over the manifest, so the files are the ones the runner signed at the source;
- the runner's signature over the upload request (`POST /api/v1/bundles <date> <bodySha256>`, kept by the server):
  which runner uploaded, and when. It is tied to this bundle only when the body hash can be rebuilt, which it usually
  cannot (see "Limits");
- each signed document (verdict, guard, decision, criteria, mutation, ...);
- that each verdict is bound to what it claims: the commit, a clean tree, the service, the outcome word and the
  criteria file's SHA-256.

Exit 0 only when every check is `verified`.

### Where the keys come from

- **`--keys <file>`** (best): a `vgate.keys/1` file the operator of the runner publishes, outside the server:

  ```json
  {
    "schema": "vgate.keys/1",
    "keys": [
      {
        "keyId": "ed25519:...",
        "algorithm": "ed25519",
        "publicKey": "-----BEGIN PUBLIC KEY-----...",
        "notBefore": "2026-01-01T00:00:00Z",
        "notAfter": "2027-01-01T00:00:00Z",
        "revokedAt": null
      }
    ]
  }
  ```

  A signature made before `notBefore`, after `notAfter` or after `revokedAt` is `failed`.

- **The server's runner registry** (`GET /projects/{slug}/runner-keys`), used when `--keys` is not given. This shows
  the evidence is intact (nobody changed it after the runner signed), but a dishonest server could hand out a key of
  its own, so it does not show who signed. The output says which source it used.

HMAC-signed evidence is always `not verifiable`: only the holder of the shared secret can check it. Use Ed25519 keys
(the default of `vgate runner enroll`) wherever a third party must be able to verify.

### Saving and replaying

`--save <dir>` keeps the bundle and its files, so you can verify again offline and hand the directory to someone else
(`vgate evidence verify <dir>`).

`--replay --repo <dir>` goes further and re-does the work: it makes a shared clone of the run's commit from a clean
checkout you name, requires the same vgate version, runs the gate for the service there in a temporary directory and
compares what it finds with what the run recorded: tests by name, the steps, the criteria states and the guard
findings. Timings are never compared. A difference is `failed`. It needs the project's stack to run on your machine.

## 3. The trust receipt

For a change (a pull request or branch), the server assembles `vgate.trust-receipt/1`:

- who wrote it (the agent's family and model when known, and whether `vgate decide` attested it or it was the agent's
  own claim);
- every run that judged it: kind, runner (or the person for a manual result), vgate version, signature and whether it
  verified when the evidence arrived, verdict, approval;
- guard findings and who approved each, with their role;
- human sign-offs and any override of an agent's failed verification, with the comment and role at the time;
- acceptance criteria counts, mutation scores, and the agent's own notes (labelled as its words);
- the audit entries about the change, with sequence numbers and short hashes, and the anchor covering them.
  These are shown only to readers who may read the audit log on its own (admin, QA lead, auditor, and a read token
  made for an auditor). For anyone else `audit.visible` is `false`, the log and the anchors are not read at all, and
  the receipt says "The audit entries are shown to admins, QA leads and auditors." in their place.

```bash
vgate receipt pr-77 --project shop          # plain text
vgate receipt pr-77 --project shop --json   # the whole receipt
```

The change page in the dashboard has the same content under Trust receipt, with a print view (Print view button, or
`/p/<slug>/changes/<id>/receipt/print?lang=id|en`) laid out for paper in Bahasa Indonesia or English. The route is
`GET /projects/{slug}/changes/{id}/receipt`, readable by any member and by read tokens.

A receipt is the server's statement: it shows what the server holds and checked itself. The way to not rely on it is to
run `vgate evidence verify` on any run it lists and `vgate audit verify` against your anchors; the page says so.

## The auditor role

`auditor` is a project role (and a read-token role: `POST /projects/{slug}/tokens` with `"role": "auditor"`). An
auditor reads runs and their evidence, changes and receipts, releases, and the project's audit log, and can sign off
nothing and change nothing. It is meant for the external reviewer, the client's security team, or the job that runs
`evidence verify`.

## Limits

- **Code in a test container can forge its own results.** A test can print "passed" or write a verdict file. That is why
  an agent's pass never clears a change by itself: the runner re-runs the agent's tests on its own and signs what it
  saw, and the criteria and guard are judged outside the container. A signature proves who signed, not that the
  signer's machine was honest.
- **No random re-execution on a second runner.** Replaying a run on an independent machine is manual
  (`--replay`); the server does not schedule it.
- **The upload body hash cannot be rebuilt byte for byte.** The upload signature covers a hash of the request body the
  runner sent; the server keeps the signature and the hash, but the original multipart bytes are not stored, so the
  verifier checks the signature over the recorded hash, not the hash against the bytes.
- **No revocation checking for RFC 3161.** A revoked TSA certificate still verifies.
- **`--tsa-ca` checks the stamps that are there.** An anchor with no `.tsr` beside it passes `audit verify` on the
  chain alone; `--tsa-ca` makes every stamp present prove itself, it does not require one.
- **A signature's date is the signer's own claim.** `evidence verify` holds a key's `notBefore`/`notAfter` against
  `signedAt`, which the key holder writes; the server refuses uploads by expired keys, but an offline check cannot
  tell a backdated signature from an old one.
- **Anchors help only if they live elsewhere.** An anchor in the server's own volume, or a repository its
  administrators can force-push, proves nothing.
- **The server can still withhold.** Anchoring detects rewriting and truncation; it cannot make a server show an
  entry it never recorded.
