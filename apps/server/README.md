# vgate server

The self-hosted vgate server: evidence bundles signed by enrolled runners, runs, files, sign-off, manual runs, an
audit chain, notifications and stats, plus the dashboard's static files. The design is in
[docs/architecture-platform.md](../../docs/architecture-platform.md); the HTTP contract is [openapi.yaml](openapi.yaml).
The server stores, verifies and shows evidence; it never computes a verdict.

It runs on [Bun](https://bun.sh) 1.4.4 and uses its native pieces: `Bun.serve` (through Hono's Bun adapter),
`Bun.SQL` for Postgres, `Bun.S3Client` for S3-compatible storage and `Bun.password` (argon2id) for passwords. Hono,
zod, openid-client and nodemailer are its only dependencies. It is its own package (own `package.json`, `bun.lock`
and `tsconfig.json`), so the vgate CLI's runtime never installs them. It imports `packages/schema/bundle.ts`,
`packages/schema/criteria.ts`, `packages/schema/journey.ts` and `packages/verification/signing.ts` by relative path; the build bundles them.

## Run it

```sh
cd apps/server
bun install
VGATE_DATABASE_URL=postgres://vgate:secret@localhost:5432/vgate bun run dev   # bun --watch src/main.ts
bun run build && bun dist/server.js                                           # production bundle
```

Then create the first instance admin (only possible while no user exists):

```sh
curl -X POST localhost:8080/api/v1/auth/setup -H 'content-type: application/json' \
  -d '{"email":"admin@example.test","name":"Admin","password":"a long passphrase"}'
```

The image (build context is the repository root) holds the server bundle and the built dashboard, on
`oven/bun:1.4.4-alpine`:

```sh
docker build -f apps/server/Dockerfile -t vgate-server .
docker run -p 8080:8080 -e VGATE_DATABASE_URL=postgres://... -e VGATE_PUBLIC_URL=https://vgate.example.test \
  -v vgate-data:/data vgate-server
```

It runs as the unprivileged `bun` user, keeps filesystem blobs in `/data`, works on a read-only root filesystem with
every capability dropped (`deploy/docker-compose.yml`), and has a `HEALTHCHECK` on `/healthz`. Migrations
(`migrations/NNNN_name.sql`) are applied at startup, each in a transaction, under a Postgres advisory lock, and
recorded in `schema_migrations`. `SIGTERM` stops accepting connections, finishes in-flight requests and the
notification worker, and exits.

## Configuration

| Variable                        | Default                   | Meaning                                                                                                                                                                         |
| ------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                          | `8080`                    | HTTP port                                                                                                                                                                       |
| `VGATE_DATABASE_URL`            | (required)                | Postgres connection string the server runs with                                                                                                                                 |
| `VGATE_MIGRATIONS_DATABASE_URL` | `VGATE_DATABASE_URL`      | The schema owner's connection, used only for migrations (see "A runtime role that cannot rewrite history")                                                                      |
| `VGATE_PUBLIC_URL`              | `http://localhost:$PORT`  | The URL people use: notification links, OIDC redirect URI; `https` makes the cookie `__Host-vgate_session` (Secure), HSTS                                                       |
| `VGATE_STORAGE`                 | `fs`                      | `fs` or `s3`                                                                                                                                                                    |
| `VGATE_STORAGE_DIR`             | `./data`                  | Blob directory (`fs`); temp directory for uploads (`s3`, default the OS temp dir)                                                                                               |
| `VGATE_S3_ENDPOINT`             |                           | S3-compatible endpoint (MinIO, Ceph, ...); empty for AWS                                                                                                                        |
| `VGATE_S3_BUCKET`               | (required for `s3`)       | Bucket                                                                                                                                                                          |
| `VGATE_S3_REGION`               | `us-east-1`               | Region                                                                                                                                                                          |
| `VGATE_S3_ACCESS_KEY`           |                           | Access key; empty uses Bun's default (`S3_ACCESS_KEY_ID` / `AWS_ACCESS_KEY_ID`)                                                                                                 |
| `VGATE_S3_SECRET_KEY`           |                           | Secret key                                                                                                                                                                      |
| `VGATE_S3_FORCE_PATH_STYLE`     | off                       | `1` for path-style URLs (`endpoint/bucket/key`): MinIO and most self-hosted stores; off is virtual-hosted (AWS)                                                                 |
| `VGATE_OIDC_ISSUER`             |                           | Turns on single sign-on (authorisation code + PKCE). Plain `http` only for a loopback issuer                                                                                    |
| `VGATE_OIDC_CLIENT_ID`          | (required with issuer)    | Client id; register `${VGATE_PUBLIC_URL}/api/v1/auth/oidc/callback` as its redirect URI                                                                                         |
| `VGATE_OIDC_CLIENT_SECRET`      |                           | Client secret                                                                                                                                                                   |
| `VGATE_OIDC_ALLOWED_DOMAINS`    | any                       | Comma-separated email domains that may sign in                                                                                                                                  |
| `VGATE_OIDC_LABEL`              | `Single sign-on`          | The login button's label                                                                                                                                                        |
| `VGATE_SMTP_URL`                |                           | `smtp(s)://user:pass@host:port` for email notifications; without it email rules are skipped with a warning                                                                      |
| `VGATE_SMTP_FROM`               | `vgate <vgate@localhost>` | Sender                                                                                                                                                                          |
| `VGATE_SESSION_TTL_HOURS`       | `168`                     | Session lifetime                                                                                                                                                                |
| `VGATE_ALLOW_PRIVATE_WEBHOOKS`  | off                       | `1` lets webhook and Slack targets be `http` and resolve to private, loopback or link-local addresses                                                                           |
| `VGATE_DASHBOARD_DIR`           |                           | The built dashboard; served at `/` with `index.html` for every other non-API path                                                                                               |
| `VGATE_MAX_BLOB_BYTES`          | `536870912` (512 MiB)     | The largest single file the server stores                                                                                                                                       |
| `VGATE_PROJECT_QUOTA_BYTES`     | `53687091200` (50 GiB)    | Stored bytes a project's bundles may reference (each blob once); `0` is unlimited. Past it a new bundle is 413                                                                  |
| `VGATE_MAX_PENDING_BUNDLES`     | `20`                      | Pending (not yet completed) bundles per runner or uploader; past it a new bundle is 429                                                                                         |
| `VGATE_SECRET_KEY`              |                           | 32 bytes (hex or base64): encrypts integration tokens at rest (AES-256-GCM). Without it the GitHub integration is refused (503)                                                 |
| `VGATE_SECRET_KEY_PREVIOUS`     |                           | The previous key while rotating: still decrypts what it encrypted (see below)                                                                                                   |
| `VGATE_GITHUB_API_URL`          | `https://api.github.com`  | The GitHub REST API base (GitHub Enterprise: `https://host/api/v3`). Instance-level only, never per project                                                                     |
| `VGATE_TRUST_PROXY`             | off                       | `1` behind a reverse proxy: the sign-in rate limit uses the last `X-Forwarded-For` hop as the client address                                                                    |
| `VGATE_WORKER_INTERVAL_MS`      | `5000`                    | How often the notification worker looks for due deliveries                                                                                                                      |
| `VGATE_DELIVERY_TIMEOUT_MS`     | `10000`                   | The absolute deadline for one notification delivery (at most `60000`; a claimed row's lease covers every delivery of its batch running to it)                                   |
| `VGATE_DELIVERY_DB_CONNECTIONS` | `3`                       | The notification worker's own database connections (1 to 8); GitHub statuses hold one each while they are sent, so this many are sent at a time and requests keep the main pool |
| `VGATE_BODY_TIMEOUT_MS`         | `10000`                   | The deadline for a JSON body to arrive (scaled up to 3x for manifests); past it 408                                                                                             |
| `VGATE_IDLE_TIMEOUT_S`          | `60`                      | Bun's idle timeout per connection; blob uploads and completions opt out and keep their own deadlines                                                                            |
| `VGATE_GC_INTERVAL_MS`          | `900000`                  | How often abandoned bundles, unreferenced blobs and expired sessions are cleaned up                                                                                             |
| `VGATE_AGENT_AUDIT_INTERVAL_MS` | `3600000`                 | How often the agent audit runs (also at startup): expired job leases, silent runners, finished jobs whose evidence no longer resolves (docs/agents.md)                          |
| `VGATE_AGENT_LEASE_SECONDS`     | `120`                     | How long a runner's claim on an agent job lasts without a heartbeat, in seconds (30 to 3600; longer for runners on slow CI)                                                     |
| `VGATE_CI_OIDC_ISSUERS`         | GitHub, gitlab.com        | OIDC issuers (comma-separated, https only) whose CI job tokens may be exchanged for a runner credential (docs/stages.md)                                                        |
| `VGATE_CI_OIDC_AUDIENCE`        | `VGATE_PUBLIC_URL`        | The `aud` a CI job token must carry                                                                                                                                             |
| `VGATE_MIGRATIONS_DIR`          | next to the bundle        | Where the SQL migrations are                                                                                                                                                    |
| `VGATE_LOG_LEVEL`               | `info`                    | `debug` also logs health probes                                                                                                                                                 |

Logs are JSON lines on stdout (errors on stderr), one per request with its id (also returned as `X-Request-Id`).

## Runner requests

`POST /api/v1/bundles` is authenticated from its headers before the server reads the body:

| Header                     | Value                                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `X-Vgate-Runner`           | the runner's key id (from enrolment)                                                                           |
| `X-Vgate-Date`             | the request time (HTTP date or ISO-8601), within 5 minutes of the server clock                                 |
| `X-Vgate-Content-SHA256`   | lower-case hex SHA-256 of the exact body bytes                                                                 |
| `X-Vgate-Runner-Signature` | base64 Ed25519 signature by the runner key over `POST /api/v1/bundles <X-Vgate-Date> <X-Vgate-Content-SHA256>` |

An unknown or revoked key, a stale date or a bad signature is 401 without a byte of the body read. The body (at most
4 MB, at most four read at once) must hash to the header, and its `vgate.signature/1` envelope must name the same key
and verify as Ed25519. `GET /runners/self` uses the same scheme over `GET /api/v1/runners/self <X-Vgate-Date>`.

## Stage ladder, CI identities and read tokens

The ladder, releases, sign-offs and promotions (docs/stages.md) live in `src/stages.ts` and `src/routes/stages.ts`. A
release is judged by the one shared decision rule (`releaseDecisionCtes` in `src/decisions.ts`, the same
`decisionStateCtes` the GitHub status uses) over the runs whose `build.digest` is the release's digest, per stage and
service. When a stage sets `requireCriteria: true`, eligibility also enforces the pure acceptance criteria rule in
`src/criteria.ts` (`run_criteria` and `run_manual_criteria`, served by `src/routes/criteria.ts`; docs/criteria.md).
When it lists `requireJourneys`, it also enforces the pure journey rule in `src/journeys.ts` (`run_journeys` and
`run_journey_members`, served by `src/routes/journeys.ts`; docs/journeys.md): per named journey, the newest completed
journey run of the release commit at the stage that counts (not partial; every member that is a service of the release
on exactly its release digest, every other member with a digest) must have passed. No counting run keeps the next stage
waiting, a failed one blocks it. A journey bundle's `journey` block is checked against its signed `verdict.json` before
it becomes a run (`validateJourneyBinding` in `src/bundles.ts`). Sign-off and promotion of one release are serialized with `SELECT ... FOR UPDATE` on its row.

- **Token exchange** (`src/ci-oidc.ts`): RS256 and ES256 with Web Crypto, no dependency. The issuer must be in
  `VGATE_CI_OIDC_ISSUERS` (default `https://token.actions.githubusercontent.com,https://gitlab.com`) before any request is made for it; its JWKS comes from
  `<issuer>/.well-known/openid-configuration` over https (no redirects, 5 s, 256 KB), cached 10 minutes and fetched
  once more on an unknown `kid`. `aud` is `VGATE_CI_OIDC_AUDIENCE`; `exp`, `nbf` and `iat` have 60 s of skew and a token
  more than 10 minutes old is refused; each `jti` works once (`oidc_jti`, purged with the other expired rows). The
  claims must match exactly one CI identity of the project (403 with one message for every other case). The runner it
  makes expires at `min(exp + 50 min, now + 1 h)` and is refused like a revoked one after that; removing the identity
  disables its runners at once. Exchanges are limited to 120 per address per 15 minutes (429).
- **A CI credential** pushes only to its identity's `pushStages` (422 otherwise), creates releases only with
  `canCreateReleases`, promotes only to `canPromote`, and cannot work agent jobs. Its runs show `origin.type: ci` with the
  identity and the claims of the job's token.
- **Read tokens**: `Authorization: Bearer vgr_...` is a read-only stakeholder of one project on `GET` requests (and
  `GET` of a run or job of that project); any other method, project or instance route is 403, an expired or revoked
  token 401. Only `sha256(token)` is stored; `last_used_at` moves at most once a minute. A token replaces any session
  cookie on the request, so it can only narrow what the request may do. A token made with `role: auditor` acts as the
  project's auditor (docs/trust.md): the same reads, plus the audit log.
- **Trust receipt**: `GET /projects/{slug}/changes/{id}/receipt` (`vgate.trust-receipt/1`) and `GET /runs/{id}/bundle`
  (manifest, signatures, upload signature) feed the dashboard's receipt and `vgate receipt` / `vgate evidence verify`.

## Security notes

- **Sessions**: a random 32-byte token in the `vgate_session` cookie (`__Host-vgate_session`, `Secure`, behind
  https), `HttpOnly`, `SameSite=Lax`, stored as its SHA-256. Every non-GET request made with a session must send the
  session's CSRF token in `X-Vgate-CSRF`; JSON endpoints also require `Content-Type: application/json`. Disabling a
  user ends their sessions; changing a password ends the others.
- **Passwords**: argon2id (`Bun.password`, OWASP's 19 MiB, t=2, at most four hashed at once; a hash with older
  parameters is upgraded at the next good sign-in). A password an admin sets (on creation, or with
  `POST /users/{id}/password`, which also ends that user's sessions) is temporary: until its owner
  chooses their own (`POST /auth/password`), every other session endpoint but `GET /auth/me` and `POST /auth/logout`
  answers 403. With single sign-on configured, an account linked to it cannot sign in with a password at all.
- **Sign-in limits**: attempts are reserved atomically before any password is checked. Per account and address pair
  10 per 15 minutes, then 429; per address (an IPv6 address by its /64) 30; per account only a growing delay (never a
  lock), so nobody can lock someone else out by failing on purpose. Successful and failed sign-ins, sign-outs and
  OIDC linking are audited (an address with no account only as a hash); each records a 12-digit label of the session.
- **Authorisation**: project roles exactly as in the contract (`PERMISSIONS` in `src/auth.ts`, tested as a table in
  `test/authz.test.ts`), re-checked when they are used (a removed member cannot finish a manual bundle; an enrolment
  token stops working when its issuer leaves, loses the role or is disabled). A non-member gets 404 for every project
  resource. An instance admin who is not a member sees the project and can manage its membership, but reaches runs,
  files and stats only by becoming a member (audited).
- **Bundles**: authenticated before they are read (above). Blobs are accepted only for a pending bundle that lists
  their hash, streamed to a temp file while hashed, and refused past the size the manifest lists. Storage is
  content-addressed but possession is proven per project. A manifest holds at most 64 documents totalling 32 MB, each
  file once; each is parsed once, only small ones (256 KiB) are kept parsed (`documentsTruncated` lists the others),
  and only two completions parse at once. A manifest can never make evidence look better: each vgate document's
  own verdict is cross-checked, an unreadable one counts as at least attention, and the run gets the worse outcome.
- **Slow senders and the database pool**: every JSON body has an absolute read deadline (408); anonymous bodies are at
  most 64 KB and read from their own pool, capped per address, so they can never hold a signed-in user's reads; a
  body abandoned midway is a 400. Blob uploads (at most 8 at once, 4 per address) stream to a temp file with no
  database connection held, then record themselves in short transactions that only try the blob's lock (and back off
  between tries), so a long upload or a busy lock never pins the pool. Uploads and completions opt out of Bun's idle
  timeout and run on their own deadlines.
- **Garbage collection**: on its own connection, never the pool. Unreferenced blob rows move to `blob_tombstones` in
  one committed transaction; then each object is deleted outside any transaction, under that blob's lock, unless an
  upload re-pinned or re-stored it. An upload writes its blob row only after checking, under the same lock, that its
  object is still stored (a pin is shared by every upload of a hash and can end early). A crash leaves only an orphan
  object, swept on the next pass, never a row without its object. Shutdown waits for a pass in flight. A missing object
  is a clean 404. This protocol and the sign-in limit are model-checked with TLA+ in CI (`docs/formal.md`).
- **Quotas**: per project storage (`VGATE_PROJECT_QUOTA_BYTES`), pending bundles per origin
  (`VGATE_MAX_PENDING_BUNDLES`), and a global cap on JSON bodies read at once (429 past it).
- **Files**: inline only for the allowlist in `servedAs` (raster images, MP4/WebM, text, JSON); everything else is an
  `application/octet-stream` attachment. Always `nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`
  and `Cross-Origin-Resource-Policy: same-origin`.
- **Notifications**: webhook and Slack targets must be `https` and resolve only to public addresses (IPv4-mapped,
  IPv4-compatible and IPv4-translated IPv6 included), checked at creation and again inside the connection's DNS lookup
  at delivery; redirects are not followed. Each delivery has one absolute deadline and at most eight run at once, so a
  slow target cannot stall the others. Webhooks carry `X-Vgate-Signature: sha256=<hex HMAC-SHA256 of the body>`.
- **Audit**: append-only (triggers refuse UPDATE, DELETE and TRUNCATE), hash-chained over code-unit-sorted canonical
  JSON (independent of locale), written in the action's own transaction under an advisory lock.
  `GET /api/v1/audit/verify` recomputes the chain; `GET /api/v1/audit/head` exports the newest entry, and
  `verify?seq=&hash=` checks the chain still reaches it (catches deleted newest entries or a rewritten chain).
  `vgate audit anchor` keeps that head outside the server and `vgate audit verify` checks the whole chain against it
  (docs/trust.md); `GET /audit/entries` and `GET|POST /audit/anchors` serve them, with `vga_` audit tokens an instance
  admin makes at `POST /audit/tokens`. Migration 0009 adds the `auditor` role, audit tokens, anchors and the stored
  upload signature.

### Rotating VGATE_SECRET_KEY

Integration tokens are encrypted with AES-256-GCM under `VGATE_SECRET_KEY`, bound to their project; each ciphertext
names the key that wrote it. To rotate: set the new key in `VGATE_SECRET_KEY` and the old one in
`VGATE_SECRET_KEY_PREVIOUS`, restart, save each project's GitHub integration again (re-encrypting its token with the
new key), then drop `VGATE_SECRET_KEY_PREVIOUS`. A lost key means re-entering the tokens; nothing else depends on it.

### A runtime role that cannot rewrite history

The schema owner can disable the audit triggers. Run the server as a role that does not own the schema, and give
migrations the owner's connection:

```sql
-- as the owner, after the first start (which applies the migrations)
CREATE ROLE vgate_app LOGIN PASSWORD '...';
GRANT CONNECT ON DATABASE vgate TO vgate_app;
GRANT USAGE ON SCHEMA public TO vgate_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO vgate_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log, schema_migrations FROM vgate_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO vgate_app;
```

Then set `VGATE_DATABASE_URL` to `vgate_app` and `VGATE_MIGRATIONS_DATABASE_URL` to the owner (re-run the grants
after an upgrade that adds tables). `test/security.test.ts` runs the server this way.

## Develop

```sh
bun test                 # bun:test against a throwaway postgres:17-alpine container (Docker), or VGATE_TEST_DATABASE_URL
bun run typecheck        # tsc, strict
bun run lint             # tsc + prettier --check
bun run build            # Bun.build -> dist/server.js + dist/migrations
bun run test:docker-smoke  # builds the image, runs deploy/docker-compose.yml (read-only, no capabilities), checks it end to end
```

Each test file gets its own database and blob directory; OIDC is tested against an in-process provider and S3 against
an in-process S3, so the tests need no network.
