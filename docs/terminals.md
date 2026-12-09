# Payment terminals and ATMs (M8)

A service that is itself an ISO 8583 host (an acquirer switch, an ATM switch, a card processor) is tested today by
someone who stands at a physical terminal, inserts a test card, types a PIN and reads the slip. This does the same at
the protocol level: vgate **plays the terminal or the ATM** and sends the service the transactions a person would,
then judges what comes back.

It is the other direction of [legacy.md](legacy.md#iso-8583-iso8583-sim-iso8583-stub). There the service is the
acquirer and the host behind it is stubbed; here the service is the host and the tests are the terminal. It uses the
same specification file, the same codec and the same rules, so an answer that breaks the service's own specification
fails the call, with the field and the rule.

It needs no hardware and no vendor account. Driving a real Android EDC device is a different lane (the device and
mobile work of M8); nothing here replaces it for a team that has to prove its terminal firmware.

## What is checked, and what never passes by accident

- **A request is checked before it is sent, an answer after.** Both against the service's specification (required
  fields present, nothing undocumented, every value valid for its type, length and format, the response code one the
  specification lists, echo fields equal to the request's).
- **A silent host is not a pass.** If no answer comes within `timeoutMs` the result says `timedOut: true` and
  `approved: false`, even when an answer arrives later (it is recorded as a late answer), and the terminal reverses as
  a real one does.
- **A reversal nobody answers is an error**, never a dropped message: `ReversalUnansweredError` carries every attempt.
- **Card data never reaches a report.** The PAN is masked to its first 6 and last 4, track 2, the expiry and the PIN
  block to their length, and the PIN and the key never appear anywhere. This holds whatever the specification marks
  `sensitive`: fields 2, 14, 35, 45 and 52 are always masked (framework/terminal/terminal.ts `withTerminalMasking`),
  errors are scrubbed of every card number, track and PIN block the terminal has seen, and any other Luhn-valid
  card-length number is masked too.
- **Amounts are integers in minor units.** A float, a string, zero or a negative number is refused before anything is
  sent.
- **Writes are guarded.** On an environment that is not `disposable` a purchase, withdrawal, reversal, repeat or raw
  send needs `<terminal>:<operation>` in `allowWrites` (docs/after-deploy.md); a balance inquiry and a sign-on do not.

## Configuration

Terminals are declared next to the other dependencies of an environment, in `environments.<env>.terminals`:

```yaml
environment:
  app:
    build: { context: services/atm-switch/app }
    port: 8080
    ports: { iso8583: 8583 } # a second port of the app, published to the tests as {app.iso8583}
    health: /health

environments:
  local:
    disposable: true
    baseUrl: '{app.url}'
    cards: deps/cards.yaml # optional: invented test cards (below)
    terminals:
      edc-1:
        spec: contracts/acquirer.iso8583.yaml # the service's own inbound ISO 8583 interface (the M6 format)
        target: '{app.iso8583}' # host:port of the service's ISO 8583 listener
        type: pos # pos | atm
        terminalId: EDC00001 # field 41
        merchantId: '000000000000001' # field 42, required for pos
        timeoutMs: 30000 # how long the terminal waits before it reverses (default 30000)
        reversalRetries: 3 # retries of an unanswered reversal (default 3)
        currency: '360' # field 49 and the EMV currency and country codes (default 360)
        utcOffsetMinutes: 420 # local time of fields 12 and 13 is the clock's UTC plus this (default 0)
        startStan: 1 # the first STAN (default 1)
```

Unknown keys, a missing `spec` or `target`, a `type` other than `pos` or `atm`, a `pos` terminal without a
`merchantId`, a `timeoutMs` that is not an integer from 1 to 600000 and a currency that is not three digits written as
text are refused with the key's path.

### A named app port

A sealed environment published one app port, the HTTP one. `environment.app.ports` adds more, by name:

```yaml
app: { port: 8080, ports: { iso8583: 8583, admin: 9000 } }
```

Each is published through the edge like the HTTP port, on a free host port chosen for the run, and is exported to the
tests as `{app.<name>}` = `127.0.0.1:<host port>` (so `{app.iso8583}` above). Names are letters and digits, and may not
be `url` or `port`; a port may not repeat another of the app. An app run as a host `command` keeps its own fixed ports.
Journeys publish the ports of every member the same way (`<member>-app.<name>` is the host port key). This was proven
by the plan tests (framework/env/env.test.ts), not by a Docker run.

The fixtures come from `createLegacyTest<paths>()` (framework/deps/legacy-fixtures.ts):

```ts
import { createLegacyTest } from '../../../framework/deps/legacy-fixtures.ts';
import { PinKey } from '../../../framework/terminal/pin-block.ts';

const test = createLegacyTest<paths>();
const zoneKey = PinKey.fromHex('0123456789ABCDEFFEDCBA9876543210'); // a test key: never a production one

test('a sale is approved', async ({ terminals, cards }) => {
  const edc = terminals['edc-1'];
  edc.pinKey = zoneKey;
  const sale = await edc.purchase({ card: cards['visa-test'], amount: 150_000_00 });
  expect(sale.approved).toBe(true);
});
```

`terminals` is test-scoped: the connections close when the test ends and the masked transcript of every exchange is
attached to the test as `terminal-transcript.json`. Asking for a terminal or a card that is not declared fails with the
names that are.

## Test cards

Cards are invented. A `TestCard` takes a PAN that is Luhn-valid and either one of the widely documented test numbers
(`DOCUMENTED_TEST_PANS`: the Visa, Mastercard, American Express, Discover, JCB and Diners numbers every sandbox
publishes) or in vgate's invented range, the prefix `999999`. Any other number is refused, so a real card number
pasted into a test never travels into a report. `inventedPan('1000001')` builds one with its check digit.

```ts
import { defineCard, inventedPan } from '../../../framework/terminal/cards.ts';

const visaTest = defineCard({
  name: 'visa-test',
  pan: inventedPan('1000001'),
  expiry: '3012', // YYMM
  serviceCode: '201',
  pin: '1234', // optional; a transaction may give its own
  emv: { '82': '1980', '9F36': '0007', '9F26': 'A1B2C3D4E5F60718', '9F27': '80' }, // optional: a chip card
});
visaTest.track2; // field 35: PAN=YYMMSSS
```

or in the `cards:` file, one entry per card (digits written as quoted text, since YAML would drop a leading zero):

```yaml
visa-test:
  pan: '9999991000001002'
  expiry: '3012'
  serviceCode: '201'
  pin: '1234'
  emv: { '9F26': 'A1B2C3D4E5F60718' }
```

A card prints as `<TestCard visa-test 999999******1002>` and in JSON with the expiry hidden and the PIN as its length.
Tags that carry the PAN or cardholder data (5A, 56, 57, 9F6B, 5F20, 9F0B) are refused in `emv`: the PAN belongs to the
card, not to its EMV data.

## PIN block

ISO 9564 **format 0** (the same block as ANSI X9.8), encrypted under a test zone PIN key with TDES: a 2-key (32 hex
characters) or a 3-key (48) key, given as `PinKey.fromHex(...)` on the terminal (`terminal.pinKey`) or on one
transaction (`pinKey:`). The clear block is the PIN field (`0`, the PIN length, the PIN, `F` fill) XOR the PAN field
(`0000` and the 12 rightmost PAN digits without the check digit); the encrypted block is field 52. A `PinKey` prints as
`<PinKey: 16 bytes>` and is private to its object; the PIN never appears in an error.

`framework/terminal/pin-block.ts` also decrypts (`decryptPinBlock0`), so a fake or reference host can check the PIN
it was sent (framework/terminal/fake-host.ts `pinOf`).

**Proven against** (framework/terminal/pin-block.test.ts): the NIST SP 800-67 Rev. 1 Appendix B TDEA sample, the FIPS
46-3 DES example through TDES with equal keys, and the format 0 construction of ISO 9564-1 with the worked example commonly quoted
from public descriptions of it (PIN 1234, PAN 4000001234562000, clear block `041234FEDCBA9DFF`; written down from those
descriptions, not re-checked against the paywalled standard); the encrypted blocks were also computed with the OpenSSL
command line. **Not done:** format 4 (AES). It is not proven against a published vector in this lane, so it is
not shipped.

## EMV data (field 55)

`framework/terminal/tlv.ts` is a BER-TLV builder and parser: multi-byte tags (`9F02`, `5F2A`, `BF0C`), long-form lengths
(`81`, `82`), constructed tags that nest. The common tags are named: 9F02 amount, 9F03 other amount, 9F1A terminal
country, 95 TVR, 5F2A currency, 9A date, 9C type, 9F37 unpredictable number, 82 AIP, 9F36 ATC, 9F10 IAD, 9F26
cryptogram, 9F27 CID, 84 and 4F application identifiers, and a few more. A known tag must have its documented length
when it is built or parsed.

Parsing refuses malformed TLV with the byte offset and the rule: a truncated tag or length, an indefinite length
(`80`), a length that is not the shortest form (`81 05`), a length past the end of the data, a padding byte (`00`,
`FF`) where a tag should start, a tag longer than 4 bytes, and trailing bytes.

For a transaction on a card with EMV data the terminal builds field 55 from its own tags (amount, other amount, country,
TVR `0000000000`, currency, date, transaction type, an unpredictable number that is a fixed hash of the terminal id and
STAN), the card's tags, and any `emv:` the test gives, which replaces both. **The cryptogram (9F26) is the card's or
the test's, a fixed invented value.** vgate does not derive issuer keys or compute a real ARQC in this lane, so it
cannot tell a host that validates cryptograms from one that does not.

## Transactions

```ts
const edc = terminals['edc-1'];
const sale = await edc.purchase({ card: visaTest, amount: 150_000_00, pin: '1234' }); // 0200, processing code 000000
sale.approved;
sale.responseCode;
sale.request;
sale.answer;
sale.timedOut;
sale.reversal;
await edc.reversal(sale); // 0420 / 0430
await edc.repeat(sale); // 0201 with the same STAN and RRN
await edc.balance({ card: visaTest, pin: '1234' }); // processing code 31xxxx
await edc.signOn(); // 0800 with field 70 = 001 / 0810
await edc.send({ mti: '0800', fields: { 7: '1209030405', 11: '000777', 70: '301' } }); // raw, exactly as given

const atm = terminals['atm-1'];
const cash = await atm.withdraw({ card: visaTest, amount: 500_000_00, pin: '1234', dispense: 'fault' }); // 01xxxx
cash.reversal; // the 0420 the ATM sent because the cash did not come out, and the host's 0430
```

- **Amounts** are integers in minor units (`150_000_00` is 150,000.00); field 4 is the amount zero-padded to 12 digits.
- **STAN** (11) starts at `startStan`, increments per message and wraps from 999999 to 1 (`setNextStan` sets it for a
  test). **RRN** (37) is the last digit of the year, the day of the year (3), the local hour (2) and the STAN (6).
  Fields 7 (UTC, `MMDDhhmmss`), 12 and 13 (local: UTC plus `utcOffsetMinutes`) come from `terminal.clock`, which a test
  can fix (`terminal.clock = () => new Date('2026-12-09T03:04:05Z')`).
- **Fields the terminal fills in** for a 0200: 2, 3, 4, 7, 11, 12, 13, 14, 22 (`051` chip with PIN, `050` chip,
  `021` magstripe with PIN, `020` magstripe), 25, 35, 37, 41, 42, 49, 52 (with a PIN) and 55 (a chip card). Only the
  fields the specification allows for that MTI are sent; a field the specification requires that the terminal cannot
  fill fails with "missing required field N". `fields: { 54: '...' }` on a call adds or replaces fields by number.
- **Calls on one terminal run one after the other**, like a real device; each takes the next STAN.
- A transaction is refused with the names of the unknown options it was given.

### Timeout and reversal

When no answer to a `purchase` or `withdraw` comes within `timeoutMs`, the terminal sends a **0420** with the original
data elements (without track data or the PIN block), the reason in field 39 (`68`, response received too late) and
field 90 (the original MTI, STAN, transmission time and two zero institution ids) when the specification defines
them, under a new STAN. Without field 90 in the specification the reversal reuses the original STAN, which is how the
host links them. The result says `timedOut: true` and carries the host's answer to the reversal in `reversal`.

A reversal that gets no answer is retried `reversalRetries` times as **0421** store-and-forward advices (as 0420 again
when the specification has no 0421), each with the reversal's STAN so the host can deduplicate, and then fails with
`ReversalUnansweredError`. Its `result` is the purchase result, with every attempt in `result.reversal.attempts`. A
balance inquiry that times out is reported (`timedOut: true`) and nothing is reversed, since nothing was debited; a
sign-on that times out throws.

An answer to the original that arrives while the terminal is reversing is kept as `result.lateAnswer` and in
`terminal.lateAnswers`: the host approved a sale the terminal had given up on, which is exactly the case a reversal
exists for. An answer with the wrong MTI is not taken for the answer: the terminal keeps waiting, times out and reverses.

### ATM dispense faults

`dispense: 'ok' | 'fault' | 'partial'` says what the cash dispenser did after an approval. `fault` sends a full reversal
(field 39 `22`, suspected malfunction); `partial` with `dispensed: <minor units>` sends a reversal with the amount that
came out in field 95 (replacement amounts: the 12-digit actual amount, then zeros), so the host gives back only the
difference. A specification without field 95 for 0420 cannot report a partial dispense, and the call says so instead of
guessing. A declined withdrawal has `dispense: 'not-attempted'` and no reversal. Processing codes: `01` and the account
(`00` default, `10` savings with `account: 'savings'`, `20` checking).

### Duplicates

`repeat(previous)` resends a request with the same fields (same STAN, RRN and time) as its repeat MTI, `0201` for
`0200`, when the specification defines it, and as the same MTI otherwise. It tests the host's idempotency: the answer
must be the first one again and the money must move once. A repeat uses no new STAN and is not reversed when it times
out.

## The reference switch

`framework/terminal/reference-switch.ts` is an invented ATM switch with an in-memory ledger and two seeded bugs, and
`reference-switch.test.ts` proves, in the style of example-remit's `prove-bugs.sh`, that the terminal catches them: the
same nine checks pass against the clean switch, and each bug fails exactly the checks it should, with the reason the
check writes itself:

1. **No reversal handling** (`noReversal`): the switch answers `00` to a reversal and keeps the money, so a dispense
   fault leaves the account debited. Fails `ATM-DISPENSE-FAULT-CREDITED`, `ATM-PARTIAL-DISPENSE-CREDITED` and
   `ATM-REVERSAL-TWICE-CREDITED-ONCE`.
2. **A duplicate is debited twice** (`duplicateDebits`): a 0201 repeat, or a second request with the same STAN, takes
   the money again. Fails `ATM-REPEAT-DEBITED-ONCE` and `ATM-SAME-STAN-DEBITED-ONCE`.

It runs in the test process, not in a sealed environment: the full service (a container, a `service.yaml`, the gate and
patches applied to a built image) is a separate piece of work.

## Guard: `terminal-contract-changed`

A terminal's `spec` is the service's own inbound ISO 8583 contract: it decides which requests a terminal may send and
which answers the service may give. An agent that may edit it can make its own change pass, so a change to it goes to a
person (guard rule `terminal-contract-changed`, docs/guard.md). It follows the provider-contract rule
(`provider-contract-changed`) and not `contract-breaking`: an OpenAPI contract is judged by direction, because a new
optional field is additive for its consumers, but a terminal specification has no safe direction. A new response code,
an optional field or a message makes an answer legal that was not, which is how a stub's contract is loosened. So any
change counts, compared as bytes with line endings normalised.

Needs a human:

- a `spec` file is changed, deleted or unreadable at head;
- a terminal now points at another `spec` path (even to a byte-identical file), or a new terminal brings a `spec` that
  was not a terminal specification at base;
- a terminal entry is removed from `service.yaml` (a terminal that is no longer played is a scenario nobody runs);
- a terminal's `type`, `terminalId` or `target` changes;
- a `spec` that is not a file inside the service directory (absolute, a URL, or leaving it), or a `service.yaml` that
  does not parse at head or at base. These are findings, never skipped.

Info, not a finding: a new terminal on a specification that was already a terminal specification at base, and a change
to `merchantId`, `timeoutMs`, `reversalRetries`, `currency`, `utcOffsetMinutes` or `startStan`.

## Not done

- **Issuer key derivation and cryptograms.** The ARQC/ARPC, session keys and the issuer's master keys are not
  computed; the card's cryptogram is a given value. A host that validates cryptograms cannot be tested for a wrong one
  here.
- **PIN block format 4** (AES) and the other ISO 9564 formats (1, 3), and key exchange (a PIN key is given by the
  test, never negotiated, and there is no DUKPT).
- **ATM device protocols** (NDC, DDC, 912): vgate speaks ISO 8583 to the switch, not to the ATM's own host protocol.
  The dispenser is a word in the test (`dispense: 'fault'`).
- **Real EDC hardware** and a physical card reader: the m8-hw lane.
- **Not proven on real hosts.** The reversal reason codes (`68` late, `22` malfunction, `17` customer cancellation),
  field 90 and field 95 follow ISO 8583:1987 as its descriptions are commonly published; every host profiles them
  differently, so the service's own specification is the authority and a field it does not define is simply not sent.
