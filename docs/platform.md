# Self-hosting the vgate platform

The vgate CLI judges every change on its own. The platform adds the place where a team sees and signs off what the
judge proved: a server and a dashboard, on your own infrastructure. Runners (your CI jobs) push signed evidence to it;
stakeholders open a link, look at the screenshots and the verdict, and approve or reject there. The thread of
screenshots pasted into a shared document and mailed around goes away.

The design is in [architecture-platform.md](architecture-platform.md); this page is how to run it.

## What you run

| Part     | What it is                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------- |
| server   | one container: the HTTP API and the dashboard (`apps/server/Dockerfile`)                       |
| Postgres | the server's database: users, projects, runs, sign-offs, the audit chain                       |
| storage  | the evidence files: a local volume by default, or any S3-compatible store (`VGATE_STORAGE=s3`) |
| a proxy  | yours (nginx, Caddy, Traefik, a load balancer): TLS in front of the server                     |

Evidence screenshots can show customer data. Keep the server, the database and the storage inside the network and
the jurisdiction your data must stay in.

## Install

Requirements: Docker with Compose 2.24 or newer, a host name with TLS in front of it.

```sh
git clone https://github.com/benebobaa/vgate.git && cd vgate/deploy
cp .env.example .env
# edit .env: VGATE_PUBLIC_URL, and POSTGRES_PASSWORD (letters and digits: openssl rand -hex 24)
docker compose up -d --build
docker compose ps        # server healthy
```

The server listens on `127.0.0.1:8080` (`VGATE_BIND`, `VGATE_PORT`): point your proxy at it and keep
`VGATE_TRUST_PROXY=1` so the sign-in rate limit sees real client addresses. Without a proxy in front, set
`VGATE_TRUST_PROXY=` (empty): a client could otherwise claim any address.

The container runs as an unprivileged user with a read-only root filesystem and no capabilities; it writes only to
the `vgate-data` volume and `/tmp`.

Open `VGATE_PUBLIC_URL`. The first visit asks for the first administrator's account; once someone has created it,
that page is gone.

## First project

1. **Create the project** (Projects → New): a short slug, e.g. `shop`.
2. **Add people** (Project settings → Members). An instance administrator creates accounts (Administration → Users);
   with single sign-on, people sign in with their company account once they have one.

   | Role          | Can                                                                  |
   | ------------- | -------------------------------------------------------------------- |
   | `admin`       | everything in the project: members, runners, notifications, sign-off |
   | `qa_lead`     | issue runner tokens, revoke runners, sign off, read the audit log    |
   | `engineer`    | see everything, upload manual results                                |
   | `stakeholder` | see everything, sign off                                             |

   Nobody can sign off a manual result they uploaded themselves.

3. **Enrol a runner** (Project settings → Runners → New token). The token is shown once and works once. Pass it in
   the environment or on standard input, not as a flag (a flag shows in `ps` and shell history):

   ```sh
   # For CI (the usual case): store nothing here, print the secrets to put in the CI's secret store
   VGATE_ENROLL_TOKEN=<token> vgate runner enroll --server https://vgate.example.test --name ci --print-env
   # A dedicated machine: stores the key in ~/.config/vgate/runners (0600)
   vgate runner enroll --server https://vgate.example.test --token-stdin < token.txt
   ```

   The runner makes its own Ed25519 key; the private key never leaves it, and the server only ever sees the public
   key. Whoever holds the private key can sign evidence as this runner, so it must never be readable by the code a pull
   request runs: in CI, only the push job gets the secrets; on a self-hosted worker, the key belongs to a user that
   never runs pull-request code (or use `--print-env` secrets in a separate push job there too).

4. **Push evidence** from a job of its own. The job that runs vgate (and the pull request's tests) uploads its
   `reports/` as a CI artifact; a second job, which runs no code from the pull request and is the only one with the
   runner's secrets, downloads it and pushes:

   ```sh
   vgate push --stage uat            # the evidence vgate wrote to reports/, signed, uploaded; prints the run's link
   ```

   [push.md](push.md) has the GitHub Actions and GitLab CI setup and every option. A push from the same job that ran
   the pull request's code is not safe on untrusted pull requests.

## Single sign-on

Any OpenID Connect provider works: Google Workspace, Microsoft Entra ID, GitLab, Keycloak, Okta. Register an app with
the redirect URI `${VGATE_PUBLIC_URL}/api/v1/auth/oidc/callback`, then set in `.env`:

```sh
VGATE_OIDC_ISSUER=https://accounts.google.com
VGATE_OIDC_CLIENT_ID=...
VGATE_OIDC_CLIENT_SECRET=...
VGATE_OIDC_ALLOWED_DOMAINS=example.test     # only these email domains may sign in
VGATE_OIDC_LABEL=Masuk dengan Google
```

People still need an account: sign-on matches the provider's verified email to an existing user, so being in the
company directory is not enough to see evidence.

## Notifications

Project settings → Notifications: Slack (an incoming-webhook URL), email (needs `VGATE_SMTP_URL`) or a webhook to any
HTTPS endpoint, for failed runs, runs that need a person, passed runs and sign-offs, optionally only for one stage or
service, in Bahasa Indonesia or English. Webhooks carry `X-Vgate-Signature: sha256=<HMAC of the body>` with the
rule's secret, shown once when the rule is created. Targets that resolve to private, loopback or link-local addresses
are refused unless `VGATE_ALLOW_PRIVATE_WEBHOOKS=1`.

## Storage in S3

Set `VGATE_STORAGE=s3` and the `VGATE_S3_*` variables in `.env` (any S3-compatible store; `VGATE_S3_FORCE_PATH_STYLE=1`
for most self-hosted ones). Files are content-addressed: the same screenshot pushed twice is stored once. The server
still needs a writable `/data` for uploads in progress.

## Backups and upgrades

Back up both:

```sh
docker compose exec -T postgres pg_dump -U vgate -Fc vgate > vgate-$(date +%F).dump
docker run --rm -v vgate_vgate-data:/data -v "$PWD":/backup alpine tar -czf /backup/vgate-data-$(date +%F).tgz -C /data .
```

To upgrade, pull the new version and `docker compose up -d --build`. Database migrations run at start, one at a
time, under a lock; there is nothing to run by hand. Read the release notes before skipping versions.

## The audit trail

Every sign-off, role change, runner enrolment and revocation, project change and run is an entry in an append-only,
hash-chained log: each entry's hash covers the one before it, and the database refuses edits and deletions of it.
Administration → Audit chain recomputes the whole chain and names the first entry that does not match. A project's
entries are under Project settings → Audit log.

## Security checklist

- TLS in front of the server; `VGATE_PUBLIC_URL` with `https` (it makes the session cookie `Secure` and turns on HSTS).
- `POSTGRES_PASSWORD` long and random; Postgres not published outside the compose network (it is not, by default).
- Runner secrets only in a push job that runs no pull-request code (never in the job that runs the tests); on a
  self-hosted worker, a key owned by a user that never runs pull-request code. Revoke a runner (Project settings →
  Runners) the moment its key may have leaked: every later bundle signed with it is refused.
- The server over https: `vgate` refuses plain http to anything but localhost unless told `--allow-insecure-http`.
- Single sign-on restricted to your domains; disable accounts of people who leave (their sessions end at once).
- Back up the database and the evidence volume; test a restore.

## Limits

- Files are served from the dashboard's own origin, as downloads unless they are images, video, plain text or JSON;
  a separate, cookieless origin for files is planned.
- `GET /audit/verify` proves the chain was not edited; it cannot prove the newest entries were not removed without an
  external anchor (export the head hash to somewhere else if you need that).
- One file range per request for video.
