# Legacy systems and third parties (M6)

A service in a bank or a payment company rarely talks only REST and Kafka. It asks a core banking host for a
balance over ISO 8583, screens a customer through a SOAP web service, sends an ISO 20022 credit transfer over IBM
MQ, and drops a fixed-width settlement file into an SFTP folder every night. Today vgate can hold an HTTP provider
to its OpenAPI contract; M6 gives every one of these the same three guarantees:

1. **A stand-in may only answer what the provider's contract documents.** A stub of the core banking host may not
   answer `0210` with a response code the host's specification does not list; a SOAP stub may not return an element
   the WSDL's schema does not declare; a test may not drop a settlement file whose trailer total is wrong.
2. **What the service sends is held to the contract.** Every ISO 8583 message, SOAP request, MQ message and file the
   service produces is checked against the same contract, field by field.
3. **The contract is held to the provider.** `vgate drift` asks the provider's own test system every day and reports
   where it no longer answers as the vendored contract says. `vgate record` captures real answers from that test
   system so stubs answer with realistic payloads, each one still checked against the contract when it is replayed.

And one guarantee about the contracts themselves: **a vendored provider contract changes only with a human's
approval** (guard rule `provider-contract-changed`). A stub is only as honest as its contract; an agent that may edit
the contract may make any stub legal.

Everything here is built and verified against invented reference systems (a fictional remittance service, a fictional
core banking host, a fictional clearing house), never against or with material from a real company.

## What M6 catches that M1–M5 cannot

The reference service `example-remit` (below) seeds one bug per protocol. Each must turn its gate red:

1. **ISO 8583 amount format.** Field 4 is sent in rupiah instead of minor units (or not zero-padded to 12 digits).
2. **No reversal.** After a `0200` debit times out, the service never sends the `0420` reversal: the customer's
   account stays debited for a transfer that failed.
3. **SOAP fault read as a pass.** The screening service answers a documented `UnknownCustomer` fault; the service
   treats it as "not on a sanctions list" and sends the money.
4. **ISO 20022 schema.** The `pacs.008`-shaped credit transfer on the MQ queue misses a required element.
5. **Batch control total.** The settlement file's trailer sums only the successful transfers' count but every amount.
6. **CSV column.** The reconciliation reader takes the amount from the wrong column of the clearing house's file.

## Kinds

Two sides as for every dependency (docs/dependencies.md, docs/catalog.md): `environment.dependencies` in
service.yaml starts the container in the sealed environment; `environments.<env>.dependencies` tells the tests how to
reach it and which contract holds it.

| Test-side kind | Container kind | Contract (vendored in the service's `deps/`) | Fixture          |
| -------------- | -------------- | -------------------------------------------- | ---------------- |
| `soap-stub`    | `wiremock`     | WSDL 1.1 with its XSDs                       | `soap.<name>`    |
| `grpc-stub`    | `grpc-sim`     | a `.proto` with the files it imports         | `grpc.<name>`    |
| `iso8583-stub` | `iso8583-sim`  | an ISO 8583 specification (`*.iso8583.yaml`) | `iso8583.<name>` |
| `ibmmq`        | `ibmmq`        | a schema per queue: JSON Schema or XSD       | `mq`             |
| `sftp`         | `sftp`         | a file format per folder (`*.format.yaml`)   | `files`          |
| `ftp`          | `ftp`          | a file format per folder (`*.format.yaml`)   | `files`          |

Tests take them from `createLegacyTest<paths>()` (framework/deps/legacy-fixtures.ts), which adds them to
`createCatalogTest`'s. The test side of each kind is parsed by framework/deps/legacy-config.ts.

**ISO 20022 is a schema, not a transport.** Its messages travel over MQ, SOAP, HTTP or files; an XSD-shaped
contract can be attached to any of them (a queue's `schema:`, a SOAP part, an HTTP stub's XML body, a file folder
`format: xml` with `schema:`). vgate does not ship ISO 20022's own XSDs; a team vendors the ones it uses, like any
provider contract. The reference uses a small invented schema shaped like `pacs.008`.

### SOAP: `soap-stub`

```yaml
environment: # the sealed environment
  dependencies:
    kyc: { kind: wiremock }
environments:
  local:
    disposable: true
    dependencies:
      kyc:
        kind: soap-stub
        adminUrl: '{kyc.adminUrl}'
        contract: deps/kyc/screening.wsdl # imports deps/kyc/*.xsd
        service: ScreeningService # optional when the WSDL has one service
        port: ScreeningSoap # optional when the service has one port; required when it has several
        proxy: kyc # optional toxiproxy proxy
```

- The WSDL gives each operation its endpoint path (`soap:address`), `SOAPAction`, SOAP version (1.1 or 1.2 from the
  binding), input element, output element and documented faults (each with its detail element).
- `soap.kyc.stub({ operation: 'ScreenCustomer', match: { 'ScreenCustomerRequest/customerId': id }, body: '<ScreenCustomerResponse …>' })`
  answers with the output element wrapped in the right envelope; `stub({ operation, match, fault: { name: 'UnknownCustomer', detail: '<…>' } })`
  answers with a documented fault (`soap:Fault`, the fault's detail element; HTTP 500, except a SOAP 1.2 `Sender`
  fault, which answers 400). A fault code must be one the envelope's SOAP version defines (1.1: `Client`, `Server`,
  `VersionMismatch`, `MustUnderstand`; 1.2: `Sender`, `Receiver`, `VersionMismatch`, `MustUnderstand`,
  `DataEncodingUnknown`). A body or a fault detail that fails the XSD, an undocumented fault and an unknown operation
  are refused, exactly like `stubViolations`. An operation that declares `soap:header` parts needs them: the stub
  supplies its output headers (`headers: ['<…>']`), and each request must carry its input headers.
- The stub's WireMock mapping matches only requests of the operation's SOAP version and input element (by namespace,
  not just local name) and of its media type (1.1 `text/xml` with a `SOAPAction` header, 1.2
  `application/soap+xml` with the `action` parameter). A request that breaks the schema cannot be expressed in a
  WireMock mapping, so `cleanup()` checks every request each of its stubs matched and fails the test when one breaks
  the contract: a test that only stubs still fails when the service sent a bad request.
- `match` keys are **local-name paths** (`A/b/c`: element local names, namespaces ignored, the last step's
  string-value (all its descendant text) compared exactly). They become a WireMock `matchesXPath` on `local-name()` steps, and `calls()` evaluates the same
  path itself (never WireMock's journal search; docs/dependencies.md explains why). An empty match is refused.
- `calls({ operation, match })` requires a non-empty `match` (so a test never sees another test's requests) and
  returns each request with its parsed payload; each is checked against the operation's envelope, media type,
  headers and input element. A matching request that is not well-formed XML is an error, never skipped.
- XSD validation runs libxml2 compiled to WebAssembly (`xmllint-wasm`), the same engine `xmllint --schema` uses: no
  native addon, the same answer on every platform. WSDL and payloads are parsed with `@xmldom/xmldom`.

### gRPC: `grpc-sim`, `grpc-stub`

A gRPC provider's contract is its `.proto` and every file it imports (resolved only inside the service's `deps/`).
`grpc-sim` is vgate's own simulator, built like `iso8583-sim`: a real gRPC server (HTTP/2, plain text) and a JSON admin
API, running in the pinned Node image from files vgate writes into the environment directory (the `.proto` files and one
bundled JavaScript file) and mounts read-only. It has to be a container: an app on the sealed network cannot reach a
server in the test process. `grpc-stub` is the test side: `adminUrl: '{<name>.adminUrl}'`, `contract: deps/<p>/<f>.proto`,
optional `service` and `proxy`; the `grpc.<name>` fixture (automatic: a session is open in every test) registers
expectations (`on('pkg.Service/Method', { request, metadata?, reply | error })`; `request` names at least one field,
and a gRPC error status is `error`, never `reply`), reads `calls()` and removes what the test created. Differences from the ISO 8583 simulator, which
share its rules (a stand-in answers only what the contract documents; a request that breaks the contract is journaled and
fails the test): an unmatched call is answered `FAILED_PRECONDITION` (there is no silent host in gRPC) and journaled, never
answered with a default; a call is filed under the session whose expectation answered it, so `calls()` needs no match
filter, and a violation fails every session that was open (it is never guessed onto one); request predicate functions are not supported (the admin API is JSON). Unary and server-streaming methods are
supported; client and bidirectional streaming are refused at registration and answered `UNIMPLEMENTED`. The full
reference (admin API, matching, deadlines, masking, coverage rows, limits) is [grpc.md](grpc.md).

### ISO 8583: `iso8583-sim`, `iso8583-stub`

An ISO 8583 contract is a specification file, because every host profiles the standard differently (field
encodings, lengths, which fields each message carries, which response codes it answers):

```yaml
# deps/corebank.iso8583.yaml
iso8583: 1987
frame: { prefix: 2, encoding: binary } # 2-byte big-endian length before every message; or { prefix: 4, encoding: ascii }
mti: { encoding: ascii }
bitmap: { encoding: binary } # or hex; a secondary bitmap is used when a field above 64 is present
fields:
  2: { name: pan, type: n, length: 19, variable: LL, sensitive: pan }
  3: { name: processingCode, type: n, length: 6 }
  4: { name: amount, type: n, length: 12 } # fixed n: zero-padded on the left
  7: { name: transmissionDateTime, type: n, length: 10, format: MMDDhhmmss }
  11: { name: stan, type: n, length: 6 }
  37: { name: rrn, type: an, length: 12 }
  39: { name: responseCode, type: an, length: 2 }
  41: { name: terminalId, type: ans, length: 8 }
  52: { name: pinBlock, type: b, length: 8, sensitive: secret }
messages:
  '0200': { name: Financial request, required: [2, 3, 4, 7, 11, 37, 41], optional: [52], answer: '0210' }
  '0210':
    { name: Financial response, required: [3, 4, 7, 11, 37, 39, 41], responseCodes: ['00', '05', '51', '91', '96'] }
  '0420': { name: Reversal advice, required: [2, 3, 4, 7, 11, 37, 41], answer: '0430' }
  '0430': { name: Reversal response, required: [11, 37, 39, 41], responseCodes: ['00'] }
  '0800': { name: Network management, required: [7, 11, 70], answer: '0810' }
  '0810': { name: Network management response, required: [7, 11, 39, 70], responseCodes: ['00'] }
echo: [11, 37, 41] # an answer carries these exactly as the request did
```

- Types `n`, `an`, `ans`, `b` (bytes, written as uppercase hex in tests), `z` (track data); fixed or `LL`/`LLL`
  variable length; a hex bitmap is uppercase too. `format` on an `n` field of the same length is one of
  `MMDDhhmmss`, `YYMMDDhhmmss`, `YYMMDD`, `YYMM`, `MMDD`, `hhmmss`, and the value must be a real date or time. A
  message boundary is required (a length prefix); ASCII encoding of numbers and lengths (BCD is a later option of the same file). The codec refuses a value
  that breaks its field's type or length instead of truncating or padding it silently. A fixed `n` field is
  left-padded with zeros only when the test's value is shorter; what the service sends must already be padded.
- **`iso8583-sim`** is vgate's own simulator: a TCP server that speaks the framed protocol and an HTTP admin API
  shaped like WireMock's (stubs, a request journal, health). It runs in a pinned Node image
  (`node:24.23.0-alpine3.24`, which runs TypeScript without a build step) with vgate's simulator files written into
  the environment directory and mounted read-only, so vgate publishes no image of its own. Exports `host`, `port`,
  `url` (`tcp://host:port`) and `adminUrl`. Admin API: `GET /__admin/health`, `POST /__admin/stubs`,
  `DELETE /__admin/stubs/{id}`, `GET` and `DELETE /__admin/requests`. A request that breaks the specification gets no
  answer and is journaled as a `request-violation`; unmatched requests get no answer either (the service sees what a
  silent host looks like) and are journaled as unmatched; an answer is journaled only once it was written.
- **`iso8583-stub`** (the service is the acquirer, the host is stubbed): `iso8583.corebank.stub({ mti: '0200', match: { 11: stan }, answer: { fields: { 39: '51' } }, delayMs })`. The answer's MTI is the
  request's documented `answer`; echo fields are copied from the request and may not be set differently; every
  answer field must be documented for that MTI, valid for its type, and field 39 must be one of the MTI's
  `responseCodes`. A fixed `n` answer field shorter than its length is zero-padded; nothing else is. `noAnswer: true`
  simulates a timeout without toxiproxy; `delayMs` is an integer from 0 to 60000. `calls({ mti, match })` returns
  each decoded request, each checked against the specification (required fields present, no undocumented field).
  A journal error (a frame that does not decode, a request that breaks the specification, an answer not built or
  not sent) fails `calls()` of the test it belongs to, and `cleanup()` fails a test when such an error arrived during
  its lifetime and no `calls()` reported it. A spec-breaking request that matches no stub cannot be told apart
  between tests running at the same time, so it fails whichever running test's cleanup sees it first: the run fails,
  the name on the failure may be a neighbour's.
- **A client** (`Iso8583Client`, framework/iso8583): encodes a message the specification allows, sends it to a host
  and returns the decoded answer, checked against the specification. Drift and record use it against a provider's
  test host.
- Sensitive fields never reach a report in clear: `sensitive: pan` keeps the first 6 and last 4 digits,
  `sensitive: secret` is replaced by its length.

### IBM MQ: `ibmmq`

```yaml
environment:
  dependencies:
    clearing: { kind: ibmmq, acceptLicense: true, queues: [CLEARING.OUT, CLEARING.IN] }
environments:
  local:
    dependencies:
      clearing:
        kind: ibmmq
        restUrl: '{clearing.restUrl}' # never with credentials in it
        queueManager: '{clearing.queueManager}'
        user: '{clearing.appUser}'
        password: '{clearing.appPassword}'
        queues:
          CLEARING.OUT: { schema: deps/clearing/pacs008.xsd, direction: out } # XSD (XML messages) or *.json (JSON Schema)
          CLEARING.IN: { schema: deps/clearing/pacs002.xsd, direction: in }
```

- The container is IBM's MQ Advanced for Developers image (`icr.io/ibm-messaging/mq:9.4.5.1-r1`). IBM publishes it
  for amd64 only (and s390x, ppc64le), so on an arm64 machine it runs under emulation: slower to start, the same
  answers. It starts only with IBM's developer licence accepted, and
  vgate never accepts it for anyone: `acceptLicense: true` must be written in the service.yaml, and without it the
  environment refuses to start with a message pointing at the licence. vgate's own CI and the reference service
  accept it (operator decision, 2026-12-07).
- Queues are created on start (`queues:`), next to the image's developer defaults. The app reaches MQ on its
  listener (`{clearing.host}`, `{clearing.port}`, channel `DEV.APP.SVRCONN`) or through the messaging REST API
  (`{clearing.restUrl}`).
- The `mq` fixture uses only the messaging REST API (`fetch`, no native MQ client): `put(queue, body, { correlationId })`
  refuses a body the queue's schema rejects; `expect(queue, match)` **browses** the queue for the message that
  carries the test's unique value, checks it against the schema and then removes **that** message by its id, so
  parallel workers never consume each other's messages; `expectNone(queue, match)`.
  `match` is a simple JSONPath for JSON messages and a local-name path for XML ones. A browse sees at most 1000
  messages (the REST API does not page): on a queue that long, `expectNone` fails ("cannot prove a message is
  absent") instead of passing. `close()` browses every declared queue and fails when any message left on it breaks
  the queue's schema, so every message the service puts on a declared queue is checked, expected or not.
- `direction` (optional) says which way a queue flows, seen from the service. On an `out` queue (the service puts)
  a test may not `put` (it would impersonate the service) and coverage asks only for `received` (a test checked
  what the service put); on an `in` queue (the service reads) a test may not `expect` (it would take the service's
  input) and coverage asks only for `put`. A queue without a direction allows both and is covered by both.
- Queue schemas are compiled when the fixture connects: an XSD that does not compile, or a JSON Schema with an
  unknown keyword or format (Ajv strict mode), stops the run instead of validating nothing.

### SFTP, FTP and batch files: `sftp`, `ftp`

```yaml
environment:
  dependencies:
    drop: { kind: sftp, user: remit, folders: [outbound, inbound] }
environments:
  local:
    dependencies:
      drop:
        kind: sftp
        url: '{drop.url}' # sftp://user:password@host:port
        # hostKey: SHA256:… # the server's key as `ssh-keygen -lf` prints it; required for any host that is not loopback
        folders:
          outbound: { format: deps/files/settlement.format.yaml, direction: out } # files the service writes
          inbound: { format: deps/files/recon.format.yaml, direction: in } # files the service reads
```

A file format is a contract like any other:

```yaml
# deps/files/settlement.format.yaml
format: fixed-width # or csv, or xml (with schema:)
encoding: ascii # ascii, utf-8, latin1
lineEnding: crlf
records:
  - type: header
    when: { at: 1, value: H } # a record's type is told by a literal at a position
    occurs: first
    fields:
      - { name: recordType, at: 1, length: 1, value: H }
      - { name: fileDate, at: 2, length: 8, type: date, pattern: YYYYMMDD }
  - type: detail
    when: { at: 1, value: D }
    fields:
      - { name: transferId, at: 2, length: 20, type: text }
      - { name: amount, at: 22, length: 15, type: number, scale: 2, pad: '0', align: right }
  - type: trailer
    when: { at: 1, value: T }
    occurs: last
    fields:
      - { name: count, at: 2, length: 8, type: number, pad: '0', align: right }
      - { name: total, at: 10, length: 18, type: number, scale: 2, pad: '0', align: right }
checks: # control totals: what a bank's batch file is judged on
  - { field: trailer.count, equals: { count: detail } }
  - { field: trailer.total, equals: { sum: detail.amount } }
```

CSV formats list `columns` (name, type, required, enum, pattern) with `header`, `delimiter` and `quote`. Every
record must match exactly one record type, every field must fit its position, type and padding, and the checks must
hold. The SFTP server is `linuxserver/openssh-server:10.3_p1-r2-ls245` (amd64 and arm64). The `files` fixture: `drop(folder, name, content)` refuses a file its folder's format rejects (so a test cannot
feed the service a file the provider would never send); `expectFile(folder, pattern)` waits for a file the service
wrote, checks it against the format and returns its parsed records; `list`, `read`, `remove`. Content can be given
as records (`[{ type: 'detail', transferId, amount }]`), rendered by the format, or as text, parsed by it.

- `direction` (optional), as on MQ queues: a test may not `drop` into an `out` folder (it would stand in for the
  service's own file) nor `expectFile` in an `in` folder. A folder without a direction allows both.
- A drop is written to a temporary name and renamed, so the service never reads half a file. After each test, the
  files it dropped that are still there unchanged are removed; a file the service took or replaced is left alone.
- A format is checked when it loads: constants, enums and CSV headers must be representable in its `encoding`, a
  pattern must compile, and an XML format's schema must compile, or the fixture fails before the first test. Amounts
  are summed as exact decimals, never floating point. XML files in `latin1` are validated against their XSD as the
  characters they hold.
- Field positions (`at`, `length`) count bytes in the file's encoding.

**FTP** is the same fixture over a second transport. `kind: ftp` takes the same `folders` (format, `direction`) and
the `files` fixture behaves identically on either (an environment has one file server, SFTP or FTP): the folder,
format, direction, atomic-drop and cleanup rules are one implementation (framework/deps/batch-files.ts) behind a small
transport interface (list, read, write, rename, remove), and coverage rows are the same. The FTP transport is
framework/deps/ftp.ts, on `basic-ftp` (pure JavaScript, MIT).

```yaml
environment:
  dependencies:
    legacy: { kind: ftp, user: remit, folders: [outbound, inbound], tls: true } # tls: explicit FTPS, optional
environments:
  local:
    dependencies:
      legacy:
        kind: ftp
        url: '{legacy.url}' # ftp://user:password@host:port, or ftps:// with tls
        ca: '{legacy.certificate}' # ftps only: the one certificate that is trusted (see below)
        passivePorts: '{legacy.passivePorts}' # announced=reachable,...: how data connections get through the edge
        folders:
          outbound: { format: deps/files/settlement.format.yaml, direction: out }
          inbound: { format: deps/files/recon.format.yaml, direction: in }
```

- **The server** is `fclairamb/ftpserver:0.16.8-alpine` (MIT, amd64 and arm64), configured by a file vgate writes into
  the run's environment directory. Options `user`, `password`, `folders` as for `sftp`, and `tls`; any other option is
  an error (a mistyped `tsl: true` must not leave a server unencrypted). Folders are directories under the server's
  root; the user logs in at the root.
- **Passive mode through the edge.** A data connection goes to a port the server announces. The server announces its
  own (a fixed range, 2122-2131, all ten published like any other port), but the edge publishes each on a host port
  chosen for the run, so the announced number is not the one that reaches the server from the host. The kind exports
  the map as `passivePorts` (`2122=54001,2123=54002,...`) and the helper applies it. Inside the environment the app
  connects to `<name>:2121` and the announced ports are reached directly (the export is the identity there). Any other
  client on the host (a host-command app) must apply the same map.
- **`faults: true` is refused for `ftp`.** The fault proxy (the edge) would stand in front of the control port only, so
  an app behind it would log in through the edge but its data connections would go to the edge's passive ports, where
  nothing listens: every listing and transfer would fail, which no test could tell from a fault it injected on purpose.
  `plan` stops with "faults on FTP would cut the data connections ... remove faults: true".
- **Passive ports are a whitelist.** When `passivePorts` is set, the helper connects only to a port that is in the map
  (as an announced port). A server that announces any other port is refused with a message naming it, and nothing is
  connected to it, so a server cannot steer the helper to another listener on the same host. Without `passivePorts`
  the announced port is used as it is.
- **Only the port of a passive answer is used.** The host is always the control connection's (EPSV, with PASV as the
  fallback), so a server that points the data connection at another address cannot make the helper connect to it.
- **FTPS** is explicit (`AUTH TLS` on the same port, before the user and password are sent), never implicit. With
  `tls: true` the server REQUIRES it and refuses a plain connection, with a self-signed certificate made for the run
  (ECDSA P-256, 30 days, for the dependency's name, `localhost` and `127.0.0.1`). `{name.certificate}` exports it as PEM;
  `ca:` makes it the only certificate the helper trusts (a pin). Certificates are always checked, for this
  connection only; nothing is switched off for the process. Without `ca:` the platform's roots are used. `ca:` with a
  plain `ftp://` url is refused.
- **A plain `ftp://` connection** sends the password in the clear, so the helper accepts it only to a loopback address
  (the sealed environment's server); any other host must use `ftps://`.
- **One command at a time.** FTP has one control connection that cannot be shared, so the helper queues its calls and
  opens the connection again when the server closed it.
- **A drop never overwrites**, but most FTP servers replace a file on rename, so the helper looks for the target first
  (a drop folder has one writer: the test). Names are compared without regard to case, because a case-insensitive
  server (IIS, for one) would let `a.csv` replace `A.csv`; a drop of `a.csv` beside `A.csv` is refused on every
  server. Between that check and the rename another writer could create the same name, and FTP has no rename that
  refuses to replace. For a folder with a `direction: in` that writer is only the test, so the window is closed; a folder
  **without a direction** is one the service may also write, and there the race is real (rare, and it replaces a file
  that the service just wrote). Give every FTP folder a `direction`. Listing times come from `MLSD` to the second; a server limited to `LIST`
  gives a coarser time, and completion of a file the service writes then rests on its size staying the same.
- The password never appears in an error, a log line or a report; it is scrubbed from messages the server or the socket
  supply.
- **What is on disk.** The kind's files are written into the run's environment directory,
  `reports/env/<service>/<dependency>/`: `ftpserver.json` holds the server's password in the clear (it is the
  environment's own throwaway credential, `vgate-dev-password` unless set), and with `tls` the private key
  `server.key` sits beside the certificate. If a CI job uploads `reports/` as an artifact, leave `reports/env` out of
  it, or anyone who can download the artifact can read them.
- Not covered: implicit FTPS, active mode, `sandbox:` drift and record for `ftp` (SFTP only; both are a later step).
  The guard `provider-contract-changed` holds the file formats of `ftp` folders like the `sftp` ones.

## Provider coverage

`reports/coverage/providers.json` (framework/deps/coverage.ts) gains a row per documented answer of each new kind:
SOAP operation × (response, each fault); ISO 8583 request MTI × response code; MQ queue × direction; file folder ×
record type. A documented answer no test simulates is a path nobody verified. It stays a report, not a gate step,
as for HTTP providers.

## Drift and record

`sandbox:` on a dependency (before M6 only `http-stub`, docs/learning-loop.md) works on the new kinds:

| Kind           | `sandbox:`                                                                                         | What drift checks                                              |
| -------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `soap-stub`    | `url`, `headers?`, `redact?`, `requests: [{ name?, operation, body, fault? }]`                     | every answer or documented fault against the WSDL and its XSDs |
| `iso8583-stub` | `host`, `port`, `timeoutMs?`, `redact?`, `messages: [{ name?, mti, fields, pad?, responseCode? }]` | every answer against the specification                         |
| `sftp`         | `name?`, `url`, `hostKey`, `folder`, `files: <glob>`, `redact?`                                    | the newest matching file against the folder's format           |

- **SOAP:** a response or a fault must carry its SOAP version's media type (`text/xml` for 1.1,
  `application/soap+xml` for 1.2); a fault its HTTP status (500; 400 for a 1.2 `Sender` fault); a documented fault
  exactly its documented detail element; a response no undocumented SOAP header. A fault the request did not name
  (`fault:`) is **refused** (not compared, exit 3), never a pass.
- **ISO 8583:** an answer whose response code refuses the request (`30`, `90`, `91`, `92`, `94`, `96` and their 1993 forms) is refused
  unless the message names that code (`responseCode:`).
- **SFTP:** `hostKey` is required even on loopback (without it: a usage error, exit 2); a folder with no matching
  file is refused.
- Exit codes as for HTTP drift: 0 every answer matches, 1 drift, 3 something was not compared.

`vgate record --env <env> --service <svc> --dependency <dep>` sends the same sandbox requests (each must have a
`name`, `[a-z0-9][a-z0-9-]{0,62}`, unique per dependency), holds each answer to the contract like drift, and writes
it to `deps/recordings/<dep>/<name>.json` (`schema: vgate.recording/1`: the request and the answer, after
redaction). A recording is example data, never a contract: `stub({ …, recording: 'charge-ok' })` (on `stubs`,
`soap` and `iso8583`) answers with the recorded answer, checked against the **current** contract when the stub is
created, so a stale recording fails the test that uses it instead of lying; giving a body, status, fault or answer
together with `recording` is refused, and ISO 8583 echo fields still come from the live request. An answer the
contract does not document is not saved; it is listed in `reports/record/<dep>.md` as a proposed contract change
for a human (exit 1). If any recording of a dependency fails, none of that dependency's recordings is written.

Redaction runs before anything is written:

- Authentication headers (`Authorization`, `Cookie`, `Set-Cookie`, `Proxy-Authorization`, any header named in
  `sandbox.headers`) are always dropped; only `content-type` is kept from an HTTP answer's headers.
- ISO 8583 `sensitive` fields are replaced by values that still validate: a PAN keeps its first 6 and last 4
  digits with zeros between (made Luhn-invalid), any other sensitive field becomes a same-length value of its type.
- `redact:` on the sandbox names more fields (JSONPath, local-name path, field number, CSV column or fixed-width
  field), replaced by a value of the same length and character set.
- The redacted recording is checked against the contract again, then scanned: a recording that still contains a
  sandbox secret (also JSON- or XML-escaped, percent-encoded or base64), a known credential shape (AWS, GitHub,
  Slack, a PEM private key, a JWT) or a Luhn-valid card number is refused.

Every line drift and record print or write (stdout, `reports/drift.json`, `reports/record/<dep>.md`) is masked the
same way: sandbox secrets, credential shapes and card numbers (`first 6 + *** + last 4`), including values a
validator quotes in its message.

## Guard: `provider-contract-changed`

Any change to a file a service's dependencies name as a provider's contract needs a human: an OpenAPI file of an
`http-stub`, a Kafka topic or MQ queue schema (with an XSD's imports), a WSDL and every file it pulls in
(`wsdl:import`, `xs:import`/`include`/`redefine`, recursively), an ISO 8583 specification on the test side **and**
the simulator's own `spec` in `environment.dependencies`, a `.proto` and the files it imports (a `grpc-stub`'s and a
`grpc-sim`'s `contract`), a file format and its XML schema. Unlike the service's own
contract, a provider's copy cannot be judged additive: a provider "adding" a status or a response code is exactly
what makes a new stub legal. This also closes a gap older than M6: vendored HTTP provider contracts and Kafka
schemas were not guarded.

- A contract added, removed or changed (bytes, line endings normalised) is a finding per file; a dependency whose
  contract path changed is a finding even when the new file is byte-identical.
- A file the base or head cannot read or parse, a URL import, an import that leaves its folder, and a service.yaml
  that fails to parse are findings, never skipped.
- A simulator and an `iso8583-stub` (or a `grpc-sim` and a `grpc-stub`) that point at each other (`{<sim>.adminUrl}`)
  but read different specifications or `.proto` files is a finding.
- A provider contract outside the service's own directory is a finding: CI runs the guard per affected service, so
  a shared contract would escape it. Vendor it under the service.
- A `grpc-sim` or `grpc-stub` `contract` outside `<service>/deps/` is a finding: that directory is the one sandbox the
  test side, the simulator and the guard all use.
- Recordings (`deps/recordings/**`) are example data, listed as info; a stub that uses one is still checked against
  the contract.

## Reference: `example-remit`

An invented domestic transfer service, in TypeScript like the other examples:

- `POST /transfers` screens the sender through the `kyc` SOAP service, debits the sender at the `corebank` host
  (`0200`/`0210`, a `0420` reversal when the debit times out), and puts a `pacs.008`-shaped credit transfer on the
  `CLEARING.OUT` queue of the `clearing` IBM MQ queue manager.
- It consumes `pacs.002`-shaped status reports from `CLEARING.IN` and moves the transfer to settled or rejected.
- `POST /jobs/settlement` writes the day's fixed-width settlement file to the `outbound` SFTP folder;
  `POST /jobs/reconcile` reads the clearing house's CSV from `inbound` and flags mismatches.
- Its suite covers every documented answer of every provider, and `prove-bugs.sh` proves the six bugs above as in
  M5: a clean run passes, each patch fails with its expected signal.
- CI job `gate example-remit` (with IBM's developer licence accepted, as above).

## Not in M6

- A service that is itself an ISO 8583 host (the tests as the terminal or ATM): M8, [terminals.md](terminals.md). It
  adds named app ports (`environment.app.ports`, [environments.md](environments.md)) so the sealed environment publishes
  the service's ISO 8583 listener to the tests.
- EBCDIC encodings, BCD lengths and ISO 8583 TPDU headers: the specification format leaves room for them.
- JMS brokers other than IBM MQ (ActiveMQ Artemis and Classic are in M7's catalog breadth, docs/catalog.md), native MQ
  clients in the test helper.
- Server and dashboard: drift and provider coverage stay CI artifacts in M6; pushing them as evidence is a later step.
- Recording through the service (a proxy between the service and a real provider while the suite runs): recordings
  come from the sandbox requests only, so a recording never contains another team's live traffic.
