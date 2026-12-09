# OTP by SMS

A login or a payment sends a one-time code by SMS. It is the most common manual step left in a regression run: a tester
reads the code off their own phone and types it in. vgate removes that step in two ways, and the test code is the same
for both.

| Where                     | The service's SMS provider is | The code is read from                                      |
| ------------------------- | ----------------------------- | ---------------------------------------------------------- |
| A PR gate (sealed)        | vgate's `sms-sink`            | the sink's admin API                                       |
| A stage gate (SIT or UAT) | the real provider             | a test SIM in a USB modem that a `vgate sim-agent` watches |

PR gates never need hardware. The SIM path is opt-in, for a team that wants the real provider, the real route and the
real handset network in the loop at a stage gate.

```ts
const otp = await sms.expect({ to: '+6281234567890', match: /kode (\d{6})/i, timeoutMs: 20_000 });
otp.code; // the first capture group; the whole match when the pattern has none
otp.text; // the message, for assertions on its wording
await sms.expectNone({ to: '+6281234567890', match: /kode/i, waitMs: 3_000 });
```

## PR gates: the sink

`sms-sink` is a catalog kind (docs/catalog.md). It is vgate's own HTTP server, started in the pinned Node image from
files vgate writes into the environment directory: no image of vgate's own is published. The service's SMS provider
base URL points at it, and nothing leaves the machine.

```yaml
# service.yaml
environment:
  app:
    build: { context: services/auth }
    port: 8080
    env:
      SMS_BASE_URL: '{sms.url}' # the provider's base URL, inside the environment
  dependencies:
    sms: { kind: sms-sink }

environments:
  local:
    disposable: true
    dependencies:
      sms: { kind: sms-sink, adminUrl: '{sms.adminUrl}' } # how the tests reach it
```

```ts
import { createCatalogTest } from '@vgate/framework/deps/catalog-fixtures.ts';
export const test = createCatalogTest<paths>();

test('[AUTH-101] login sends a code that logs the user in', async ({ api, sms }) => {
  await api.as('anonymous').post('/auth/otp', { body: { phone: '+6281234567890' } });
  const otp = await sms.expect({ to: '+6281234567890', match: /kode (\d{6})/i });
  await api.as('anonymous').post('/auth/verify', { body: { phone: '+6281234567890', code: otp.code } });
});
```

What the service may call:

- `POST /sms`, JSON `{ "to": "+628...", "from"?: "...", "text": "..." }` or the same as form fields, answers `202 {"id"}`.
- `POST /2010-04-01/Accounts/{AccountSid}/Messages.json`, form fields `To`, `From` (or `MessagingServiceSid`) and
  `Body`, answers `201` with the shape of Twilio's "Create a Message" resource (`sid`, `account_sid`, `to`, `from`,
  `body`, `status: "queued"`, ...), because many services use that API. Any credentials, or none, are accepted. Errors
  come in Twilio's own shape (`code`, `message`, `more_info`, `status`). Switch the route off with
  `options: { twilio: false }`: the request then gets `404`.

A request that breaks the rules gets `400` and is never stored: a `to` that is not an E.164 number (a `+` and 8 to 15
digits), a missing text, a body that is not JSON or a form. It is journaled as a `request-violation`, without the values
it carried, and so is a request to a route the sink does not have (`refused`). A test that waits for a message the sink
refused gets that in its timeout error ("the sink refused 1 request(s)"), so a malformed provider call is found where it
happened and not as a mystery timeout.

The sink keeps the newest 10 000 messages in memory and says how many it dropped. Exports: `url` (for the service),
`adminUrl` (for the tests), `host`, `port`. The admin API is on its own port: `GET /__admin/messages?to=&since=&afterSeq=&limit=`
(oldest first, each with `id`, `seq`, `to`, `from`, `text`, `receivedAt`, `api`), `DELETE /__admin/messages`,
`GET /__admin/violations`, `GET /__admin/health`.

## Stage gates: a test SIM

At a stage gate the service sends a real SMS through its real provider to a SIM that vgate holds. A small agent, `vgate
sim-agent`, runs on a Linux box next to the modems, reads what arrives and hands one SIM to one test at a time.

```yaml
# service.yaml
environments:
  stage:
    baseUrl: https://stage.shop.example
    disposable: false
    allowWrites: ['POST /auth/otp', 'sms:lease'] # leasing a SIM changes shared hardware, so it is listed
    sms:
      simFarm:
        url: https://sims.lab.example # the agent, behind your own TLS proxy
        tokenEnv: SIM_AGENT_TOKEN # the NAME of the variable that holds the token
        number: '+6281200000001' # optional: lease this SIM; any free one when left out
        leaseSeconds: 600 # optional, 30 to 3600 (default 600): how long the test may hold the SIM
        leaseWaitSeconds: 30 # optional, 0 to 600 (default 30): how long to wait when every SIM is taken
```

The same test works unchanged. The fixture leases a number for the test's lifetime and returns it when the test ends,
passed or failed. `sms.number` is the leased number, to type into the app:

```ts
test('login with a real SMS', async ({ page, sms }) => {
  await page.getByLabel('Phone').fill(sms.number!);
  await page.getByRole('button', { name: 'Send code' }).click();
  const otp = await sms.expect({ match: /kode (\d{6})/i, timeoutMs: 60_000 }); // `to` defaults to the leased number
  await page.getByLabel('Code').fill(otp.code);
});
```

An environment that has `sms.simFarm` and an `sms-sink` dependency is refused: the fixture would not know which one the
service sends to. If no SIM can be leased in time, the test fails with `no SIM available` and says why (every SIM leased
or not registered on its network): an infrastructure failure, never a pass. A write to a shared environment goes through
the write guard (docs/after-deploy.md): without `sms:lease` in `allowWrites`, the fixture refuses before it asks the
agent for anything. An `http` agent URL is refused unless it is on this machine or `allowInsecureHttp: true` is set,
because the token and every code would cross the network in clear text.

## What the helper does, and never does

- It looks only at messages that arrived after it started, or after `sms.mark()`. "After" is the source's own sequence
  number, never a clock: Docker's clock and the host's differ. `mark()` on a SIM first has the agent read the modem once
  more, so a message still in the modem is not missed.
- `expect` returns a message at most once. A test that asks for a resend gets the resend, not the first code again.
- `expect` and `expectNone` check their options: an unknown key (a misspelt `timeout`), a `to` that is not E.164, an
  empty `match` or a bad duration is an error before anything is read.
- `expectNone` passes only after it has read the source. A source it could not read, at any point of the wait, is an
  error: it did not look, so it cannot say that nothing came. A matching message that is already there and was not read
  counts as "arrived".
- A SIM lease that expired or an agent that restarted in the middle of a test is an error ("the SIM lease is gone"),
  never an empty inbox.
- Nothing it writes into an error, an attachment or `inspect`/`toJSON` carries a code: every run of four or more digits
  is replaced (`kode ******`), numbers keep their first three and last three characters, and the SIM agent's token is
  never shown. The `code` and `text` it returns to the test are the test's own, unmasked.

## Setting up the agent

What it needs, in general terms:

- A Linux machine that stays on (a small board or an old laptop is enough) with ModemManager installed and running.
- One USB modem per SIM, or an old phone, that ModemManager supports (`mmcli -L` lists it). A modem that exposes a
  serial or QMI/MBIM interface and keeps SMS in the SIM storage is the simple case.
- A test SIM per modem, with an active number and no PIN, whose number is the one the service sends to. Prepaid SIMs
  expire without top-ups and carriers may filter short codes or bulk senders: check that a real SMS reaches the SIM first.
- A TLS reverse proxy if the tests run on another machine. The agent speaks plain HTTP and listens on `127.0.0.1:8737`.

`sims.yaml` names each SIM's modem and its own number, because ModemManager often does not know the number of a
prepaid SIM:

```yaml
sims:
  - modem: 0 # the index at the end of the modem's D-Bus path (mmcli -m 0); it changes when the modem moves to another port
    number: '+6281200000001'
  - modem: '860000000000001' # or its equipment identifier (the IMEI), quoted: YAML would drop a leading zero
    number: '+6281200000002'
```

```bash
export VGATE_SIM_AGENT_TOKEN="$(openssl rand -hex 32)"      # at least 32 characters
vgate sim-agent check --config sims.yaml                    # mmcli present, modems found, each SIM's modem registered, token set
vgate sim-agent serve --config sims.yaml                    # --listen 127.0.0.1:8737 --poll-ms 1000
```

Give the tests the same value in the variable `sms.simFarm.tokenEnv` names. `check` exits 0 when everything is ready and
3 when not, with the fix for each failed check; it prints numbers masked and a modem by a short hash, never the token.

The agent reads SMS with `mmcli -L -J`, `mmcli -m <n> -J`, `mmcli -m <n> --messaging-list-sms -J` and
`mmcli -s <path> -J`, every `poll-ms` (default 1000, 100 to 60000). A message is stored, then deleted from the modem
(`--messaging-delete-sms=<path>`), because SIM storage is small. It takes only a received text message: a message still
arriving (parts missing), a draft, a status report and a binary message stay where they are. Messages are kept in memory
only, at most one hour and 1000 per SIM, and are dropped when their lease ends; nothing is written to disk.

The agent's API, all JSON, all needing `Authorization: Bearer <token>` (a missing or wrong token is `401` with the same
empty answer, whatever the path, and the token is compared in constant time):

| Request                                      | Answer                                                                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                | `{ ok, sims, ready, leased, messages }` (counts)                                                                                                                                              |
| `GET /sims`                                  | `{ sims: [{ number, leased, ready }] }`, no message content                                                                                                                                   |
| `POST /leases { number?, ttlSeconds }`       | `201 { id, number, expiresAt }`; `409` when no SIM is free or the SIM is leased or not registered; `404` for an unknown number; `400` for a bad request (`ttlSeconds` 30 to 3600 is required) |
| `GET /leases/{id}/messages?since=&afterSeq=` | the messages to that number first seen after the lease began, oldest first, and `lastSeq`; `sync=1` reads the modem once more first                                                           |
| `DELETE /leases/{id}`                        | `204`; the lease's messages go with it                                                                                                                                                        |

A lease is exclusive. It ends when the test returns it or when its time is up; a SIM whose lease expired is free again.
When the agent grants a lease it reads the modem once first, so a message that arrived before the lease is not taken
for the test's. A SIM whose modem is gone, not registered on a network or locked is not leased, and the agent's log says
why.

## Security notes

- A one-time code is a secret and a phone number is personal data. The agent's log never prints a message text, a sender
  or the token; numbers are masked, a modem is a short SHA-256 prefix of its equipment identifier. The helper masks as
  above. Use test numbers and test SIMs only.
- The agent is plain HTTP. Anyone who can reach the port and has the token can lease a SIM and read its messages.
  Keep it on `127.0.0.1`, or put your own TLS reverse proxy (and a network rule) in front of it. When it listens on
  another address the agent warns on stderr.
- The token must be at least 32 characters and is compared in constant time. It is read from `VGATE_SIM_AGENT_TOKEN`
  and passed to nothing else: `mmcli` is not given it.
- The SIM in a modem that the agent watches is dedicated to it: the agent deletes the messages it stores. Do not use the
  same SIM or modem for anything else.
- The sink holds the messages the service sent in memory, in a disposable environment, and is gone with it.

## Not proven on hardware

This was built and tested against fakes, and no modem has been used yet. State it plainly in a runbook until someone has.

- The agent has not yet been run against a real modem. Its `mmcli` output parsing is written from ModemManager's
  documentation (the `mmcli` man page, <https://www.freedesktop.org/software/ModemManager/man/latest/mmcli.1.html>, and the
  D-Bus API of the modem and SMS objects, <https://www.freedesktop.org/software/ModemManager/api/latest/>) and checked
  against a pretend `mmcli` (`framework/sms/agent/fake-mmcli.ts`), not against the real tool. The fields it relies on:
  `modem-list`; `modem.generic.state`, `modem.generic.equipment-identifier`, `modem.generic.unlock-required`,
  `modem.3gpp.registration-state`; `modem.messaging.sms` (also read in its nested form); `sms.content.number`,
  `sms.content.text`, `sms.content.data`, `sms.properties.state`, `sms.properties.pdu-type`. ModemManager prints a
  missing value as `--`. `mmcli -J` needs a ModemManager new enough to have JSON output. Report what a real modem prints
  differently and fix the parser and the fake together.
- The Twilio-shaped route follows Twilio's public API reference
  (<https://www.twilio.com/docs/messaging/api/message-resource>): the path, the form fields, the `201` body and the
  error shape with its codes (`21211` invalid `To`, `21602` no `Body`, `21603` no `From`) are written from that page,
  not from a live account. Other providers' SMS APIs are reached through `POST /sms` or by pointing the service at a
  wrapper.
- Not proven: multipart (long) messages arriving on a real network, messages in the modem's own storage rather than the
  SIM's, modems that keep SMS in a different storage, a modem that re-enumerates under another index while a lease is
  held (an equipment identifier survives it, an index does not), carriers that delay or drop OTPs, and a TLS proxy in
  front of the agent.
- Only text messages are read. A binary SMS, a flash message or a MMS is left on the modem.
