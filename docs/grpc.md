# gRPC stubs (`grpc-stub`)

A gRPC provider is held to its vendored `.proto` contract in both directions, with the same guarantees as HTTP and
SOAP stubs ([legacy.md](legacy.md), [dependencies.md](dependencies.md)):

1. **A stub may only answer what the `.proto` documents.** Every reply message is validated against the method's output
   type before registration: unknown fields, wrong types, out-of-range integers, non-existent enum values, missing
   proto2 `required` fields, and simultaneous `oneof` members are refused with `StubViolation`. Proto3 explicit
   `optional` presence is preserved on the wire. An error answer (`error`) must name a real non-`OK` gRPC status code,
   its details are messages of the contract, and no metadata may overwrite what gRPC itself sends (see below).
2. **Everything the service sends is checked against the `.proto`.** Every incoming request is inspected at the
   protobuf wire level against the method's input type before decoding. Unknown protobuf field numbers (top-level or
   nested), invalid wire types, 32-bit varints outside their range (`int32`, `uint32`, `sint32`, enums are range-checked,
   not truncated) and a `bool` other than 0 or 1, unknown enum numbers, invalid UTF-8 strings, calls to undeclared methods, and valid
   requests matching no expectation are never answered silently: the server returns an error status and records a
   violation that fails the test in `calls()` or `cleanup()`.
3. **Provider `.proto` contracts change only with human approval.** The guard rule `provider-contract-changed` tracks
   the declared `.proto` and every local file it transitively imports.

## Where the stub runs: the `grpc-sim` container

A sealed environment is a Docker internal network: the app container can reach other containers on it, never a server
in the test process. So the stub is not an in-process server. It is vgate's own simulator, `grpc-sim` (the container
kind, [catalog.md](catalog.md)), a real gRPC server (HTTP/2, plain text) in a pinned Node image, and the tests drive it
through its JSON admin API, the way they drive `iso8583-sim` ([legacy.md](legacy.md)). Two sides, as for every
dependency:

```yaml
# service.yaml
environment:
  app:
    env:
      LEDGER_ADDRESS: '{ledger.url}' # host:port inside the environment, e.g. ledger:50051
  dependencies:
    ledger:
      kind: grpc-sim
      contract: deps/ledger/ledger.proto # the same file the test side names
      service: acme.ledger.v1.Ledger # optional: serve one proto service when the file declares several

environments:
  local:
    disposable: true
    dependencies:
      ledger:
        kind: grpc-stub
        adminUrl: '{ledger.adminUrl}'
        contract: deps/ledger/ledger.proto # must live under <service>/deps/; imports may not leave it
        service: acme.ledger.v1.Ledger # optional, as above
        proxy: ledger # optional: toxiproxy proxy name (requires one toxiproxy dependency)
```

- `grpc-stub` is refused on a non-disposable environment.
- `contract` must be a `.proto` file inside `<service>/deps/`. Local `import` statements resolve relative to the
  importing file or `<service>/deps/`, and any URL import, absolute path, `..` traversal, or symlink escaping `deps/`
  is refused. The sandbox is the service's own `deps/` directory on all three sides: the test side, the simulator (vgate
  fills in the `serviceDir` option itself, so it is never the nearest `deps/` above the contract when `deps/`
  directories nest) and the guard. A contract outside it is refused by each of them. Bundled Google well-known types (`google/protobuf/any.proto`, `duration.proto`,
  `empty.proto`, `field_mask.proto`, `struct.proto`, `timestamp.proto`, `wrappers.proto`) are loaded from
  `protobufjs` without network or outside-filesystem access.
- The simulator needs no image of its own. When the environment is written, vgate copies the root `.proto` and every
  file it imports into `<envDir>/<name>/proto/` (keeping their layout under `deps/`) and writes one JavaScript file,
  `sim.mjs`: the simulator's source plus `@grpc/grpc-js` and `protobufjs`, bundled by esbuild's JS API at that moment
  (from the runtime's `node_modules`; esbuild is a pinned direct dependency). `@grpc/proto-loader`, which grpc-js loads
  lazily for channelz and ORCA only, is replaced by a stub, so a single protobufjs (8.8.1) is in the bundle. The bundle
  starts with one notice block holding name, version, licence and the full licence text of every package in it
  (esbuild alone drops the BSD text of protobufjs, which lives in a LICENSE file). The directory is mounted read-only at
  `/opt/grpc-sim` and the container runs `node /opt/grpc-sim/sim.mjs /opt/grpc-sim/proto/<file>.proto --root
/opt/grpc-sim/proto --grpc-port 50051 --admin-port 8080`. The bundle is deterministic (same sources, same bytes),
  has no source map and nothing of the host in it (module comments are `node_modules/<package>/...` paths without
  pnpm's store directories). The sources and esbuild come from the runtime: `VGATE_RUNTIME` (which the CLI sets in its
  own process as well as for its steps, so `vgate up` from the standalone binary finds the extracted runtime), else the
  checkout.
- Exports: `host`, `port`, `url` (`host:port`, what a gRPC client dials), `adminUrl`. Health is an `exec` check
  (`wget -q -O- http://127.0.0.1:8080/__admin/health`) that answers only after the `.proto` loaded and the gRPC port
  listens.
- The test side is `createLegacyTest<paths>()`'s `grpc` fixture (`grpc.<name>`, test-scoped), not `createDepsTest`:
  `grpc-stub` lives next to `soap-stub` and `iso8583-stub`. It is an **automatic** fixture: a session is open in every
  test of a service that declares a `grpc-stub`, so a call the app makes during a test that never mentions `grpc` and
  breaks the contract (or matches nothing) still fails that test.

### The admin API

JSON over HTTP on the admin port, shaped like the ISO 8583 simulator's. Values plain JSON cannot hold (bytes, 64-bit
integers, `NaN`, regular expressions) are one-key tagged objects (`{"$bytes": "<base64>"}`, `{"$bigint": "..."}`,
`{"$number": "NaN"}`, `{"$regex": "...", "$flags": ""}`); `framework/grpc/wire-json.ts` writes and reads them. Data
that looks like a tag stays data: an object key that starts with `$` is written with one more `$` (a map the app sent
with the key `$bytes` is `{"$$bytes": ...}` on the wire) and read back without it, in both directions, so the journal
returns exactly what the app sent.

| Request                                           | What it does                                                                                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /__admin/health`                             | `200` once the contract loaded and the gRPC port listens                                                                             |
| `GET /__admin/info`                               | the journal position (`seq`) and the contract's methods                                                                              |
| `POST /__admin/expectations`                      | registers `{ owner, method, request?, metadata?, reply \| error, trailingStatus?, ... }`; `201 { id }`, or `422` with the violations |
| `DELETE /__admin/expectations/<id>?owner=<owner>` | removes one (`400` without `owner`, `404` when it is not that owner's)                                                               |
| `DELETE /__admin/expectations?owner=<owner>`      | removes every expectation of one owner (`400` without `owner`)                                                                       |
| `GET /__admin/journal`                            | `{ seq, calls, violations }`: decoded requests, masked metadata, the expectation that answered, every violation                      |

The test side validates an expectation before it sends it, **and the simulator validates it again** from the JSON it
receives; the test side also checks the JSON round trip of what it sends, so what the simulator checks is what the
test side checked. Credential values are masked **in the simulator, before anything is stored**: a journal entry never
holds an `authorization`, `x-api-key` or cookie value, whoever reads it. The admin API has no authentication: it is
reachable by whoever can reach the container, as the other simulators' are, and `owner` is a bookkeeping id, not a
credential. A method that is not a string, or any other malformed expectation, is `422`, never a crash.

## Using `grpc.<name>` in tests

```ts
const handle = await grpc.ledger.on('acme.ledger.v1.Ledger/Debit', {
  request: { account_id: accountId, amount: { currency: 'USD' } }, // at least one field, a value this test made unique
  metadata: { 'x-tenant-id': 'tenant-sg' },
  reply: {
    entry_id: 'ent-1',
    entry_status: 'POSTED',
    new_balance: { currency: 'USD', units: '900', nanos: 0 },
  },
});

// Error status (canonical gRPC error status name or numeric code 1..16): `error`, never `reply`.
// Details are messages the contract declares (vendor google/rpc/error_details.proto under deps/ and import it to use
// google.rpc.ErrorInfo and the other standard ones), written as JSON and validated like a reply; vgate encodes the
// google.protobuf.Any and the google.rpc.Status itself, with the status's own code and message.
await grpc.ledger.on('acme.ledger.v1.Ledger/Debit', {
  request: { account_id: missingId },
  error: {
    status: 'NOT_FOUND',
    message: 'account does not exist',
    details: [{ type: 'google.rpc.ErrorInfo', value: { reason: 'ACCOUNT_MISSING', domain: 'ledger.acme.example' } }],
  },
});

// Server-streaming RPC: reply is a list of validated messages (or `error`; `trailingStatus` ends the stream with one):
await grpc.ledger.on('acme.ledger.v1.Ledger/StreamEntries', {
  request: { account_id: accountId },
  reply: [
    { entry_id: 'e-1', amount: { currency: 'USD', units: '10' }, entry_status: 'POSTED' },
    { entry_id: 'e-2', amount: { currency: 'USD', units: '25' }, entry_status: 'POSTED' },
  ],
});

const calls = await handle.calls(); // also: await grpc.ledger.calls({ method, request })
```

### Expectations, matching, and deadlines

- **Field names:** both proto field names (`account_id`) and standard proto3 JSON lowerCamelCase aliases (`accountId`)
  are accepted in `request` matchers and `reply` objects (setting both aliases at once is refused). A field's exact
  name always wins over another field's alias (`fooBar` is the field `fooBar`, not the camelCase alias of `foo_bar`).
- **Request matching:** `request` must name at least one field: the simulator is shared by every test, so an
  expectation that matches every call would answer other tests' calls too (`request is empty: a stub must match on a
value this test made unique, or it answers other tests too`, as the ISO 8583 stub says). Every key and value is
  validated against the method's input type at registration time and matched recursively as a partial subset against
  decoded requests. A method whose input has no fields (`google.protobuf.Empty`) is matched on `metadata` instead,
  which must then name at least one header. Matching follows field presence: a field with implicit presence (proto3
  scalars and enums) that is absent reads as its zero value, so `{ limit: 0 }` matches it; a field that tracks presence
  (proto2 `optional`/`required`, proto3 `optional`, oneof members, messages) that is absent matches nothing, not even
  its own `[default = 7]`: only a call that set it matches a matcher that names it. There is no "absent" matcher.
  A predicate function is **not** supported (the stub runs in its own container and takes JSON only); it is refused
  with a `StubViolation` naming this.
- **Metadata matching:** `metadata` matches incoming HTTP/2 headers (lowercased keys; exact `string`, `RegExp`, or
  `Buffer`/`Uint8Array` for `-bin` keys; they travel as tagged JSON). A RegExp may not have the `g` or `y` flag: it keeps
  `lastIndex` between calls and would match every other identical call only.
- **Replies are messages, errors are `error`:** `reply` is always read as a message of the output type (a `status` field
  of the output message, like `HealthResponse.status`, is just a field); a gRPC error status is `error: { status,
message?, details?, metadata? }`. Exactly one of the two answers a call.
- **Response metadata:** `responseMetadata`, `trailingMetadata` and `error.metadata` may not hold `grpc-*` keys,
  `content-type`, `te`, `user-agent`, `host` or the hop-by-hop headers: grpc-js copies user metadata over its own
  headers and trailers, so `grpc-status: 0` would turn an error into a success. Values must be printable ASCII (a
  `-bin` key takes bytes), as grpc-js requires; the simulator checks them again, since one bad value must not take the
  shared simulator down (and a handler that still throws is journaled as `handler-error`, answered `INTERNAL`, and the
  simulator keeps serving).
- **Precedence:** when multiple expectations match a call, the most specific matcher wins (ties broken by most
  recently registered).
- **Streaming:** unary and server-streaming RPCs are supported. Client-streaming and bidirectional-streaming RPCs are
  refused clearly at registration (`StubViolation`) and return `UNIMPLEMENTED` with a recorded violation if called.
- **Deadlines:** `delayMs` and `streamIntervalMs` (at most 60 000 ms: Node fires a longer timer after 1 ms) honour the client's `grpc-timeout` deadline (`call.getDeadline()`).
  Calls whose deadline expires before completion return `DEADLINE_EXCEEDED` and are recorded with outcome
  `DEADLINE_EXCEEDED` rather than as contract violations.
- **Isolation between tests and parallel workers:** every `grpc.<name>` session has an `owner` id that its
  expectations carry to the simulator, and the simulator files a call under the owner of the expectation that answered
  it. `calls()` therefore returns only what the test's own expectations answered, with no filter needed. A violation
  (an unknown field, an unmatched call, an undeclared method) is **never** filed under one session by guessing: a request
  that breaks the contract cannot be told apart between tests running at the same time, so it fails every session that
  was open when it happened. The run fails; the name on the failure may be a neighbour's. This is what the ISO 8583
  simulator does for a request that breaks its specification.
- **Unmatched calls:** the ISO 8583 simulator leaves an unmatched request unanswered (the service sees a silent host).
  gRPC has no silence: the simulator answers `FAILED_PRECONDITION` naming the method and what it received, never a
  default reply, and journals the call as `unmatched-request`, which fails the test in `calls()` or `cleanup()`.
- **Cleanup:** `cleanup()` removes the session's expectations, then throws a `StubViolation` for every violation of the
  session that `calls()` did not already report.

## Secret masking

Sensitive metadata keys (`authorization`, `proxy-authorization`, `x-api-key`, `cookie`, `set-cookie`, and keys
containing `auth`, `token`, `secret`, `password`, `api-key`, `cookie`, `credential`, or `private-key`) and values
matching credential shapes (Bearer/Basic tokens, JWTs, AWS keys, GitHub tokens, Slack tokens, PEM private keys) are
always replaced with `<redacted>` in `calls()` recordings and in every violation or error message.

**Request bodies are masked too, before the simulator journals them:** every value of a field whose name looks like a
secret (words such as `password`, `token`, `secret`, `pan`, `card_number`, `cvv`, `cvc`, `pin`, `otp`, `api_key`,
`private_key`, `credentials`, also as map keys) is `<redacted>`, and credential shapes inside the other strings are
masked. The field stays in the call, so a test sees that it was sent, but `calls()` cannot return its value, and a
`calls({ request })` filter on a masked field matches nothing. Matching an expectation happens before masking and
uses the real value. The same masking applies to the request printed in an unmatched-call reason.

## Provider coverage

`framework/deps/coverage.ts` includes `grpc-stub` dependencies in `reports/coverage/providers.json`:

- One `OK` row per declared RPC method (`stubbed: false` when no test registered an `OK` reply for that method).
- One row per distinct non-`OK` gRPC error status exercised by the tests on that method (for example `NOT_FOUND`,
  `PERMISSION_DENIED`, `UNAVAILABLE`).

## Guard: `provider-contract-changed`

`cli/provider-contracts.ts` collects the `.proto` file named by every `grpc-stub` dependency across all environments
**and by the container-side `grpc-sim`'s `contract` option** plus every file either transitively imports (`import`, `import public`, `import weak`). Adding, removing, editing, or
repointing any of those files, or introducing a URL, absolute, escaping, missing, or unparseable `.proto` import,
produces a `provider-contract-changed` finding requiring human approval. A `grpc-sim` and a `grpc-stub` that point at
each other (`adminUrl: '{<sim>.adminUrl}'`) but name different `.proto` files are a finding too. Bundled `google/protobuf/*.proto` well-known
imports require no local copy unless vendored under `deps/`.

## Library choices and limits

- **Transport:** `@grpc/grpc-js` 1.14.7 (Apache-2.0, pure JavaScript HTTP/2 gRPC server and client).
- **Proto parsing and wire inspection:** `protobufjs` 8.8.1 (BSD-3-Clause, pure JavaScript, bundled well-known types).
- **Bundling the simulator:** `esbuild` 0.28.2 (MIT), loaded only when a `grpc-sim` is written. In the standalone
  binary the runtime is extracted and `pnpm install --frozen-lockfile` runs in it (cli/runtime.ts), which installs
  esbuild with the rest of the runtime's dependencies; the binary itself never bundles anything.
- **Limits:** client-streaming and bidirectional-streaming RPCs are not supported; proto2 groups (the `DELIMITED`
  message encoding, wire types 3 and 4) are not supported either, and a request that sends one is refused as a wrong
  wire type; `vgate drift` and `vgate record`
  do not yet probe live gRPC sandboxes.
