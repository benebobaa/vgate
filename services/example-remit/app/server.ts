/**
 * example-remit (openapi.yaml): an invented domestic transfer service (currency IDR, minor unit sen). It screens the
 * sender through a SOAP service, debits the sender's account at a core banking host over ISO 8583, puts a
 * pacs.008-shaped credit transfer on an IBM MQ queue, consumes the clearing house's pacs.002-shaped status reports from
 * another queue, writes a fixed-width settlement file to an SFTP folder and reconciles the clearing house's CSV.
 *
 * Every client here is the app's own (it is the system under test and never imports vgate): SOAP over fetch with XML
 * strings, an ISO 8583 TCP client with a 2-byte length frame, the IBM MQ messaging REST API, and ssh2 for SFTP.
 *
 * Runs as a container in its sealed environment (service.yaml `environment:`, app/Dockerfile).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import pg from 'pg';

const ssh2 = createRequire(import.meta.url)('ssh2') as typeof import('ssh2');

const env = (name: string, fallback: string) => process.env[name] ?? fallback;
const config = {
  port: Number(env('REMIT_PORT', '8093')),
  apiKey: env('REMIT_API_KEY', 'remit-key'),
  kycUrl: env('KYC_URL', 'http://localhost:8080/soap/kyc'),
  kycTimeoutMs: Number(env('KYC_TIMEOUT_MS', '3000')),
  corebankHost: env('COREBANK_HOST', 'localhost'),
  corebankPort: Number(env('COREBANK_PORT', '8583')),
  corebankTimeoutMs: Number(env('COREBANK_TIMEOUT_MS', '1500')),
  terminalId: env('COREBANK_TERMINAL_ID', 'REMIT001'),
  mqRestUrl: env('CLEARING_REST_URL', 'http://localhost:9080'),
  mqQueueManager: env('CLEARING_QMGR', 'QM1'),
  mqUser: env('CLEARING_USER', 'app'),
  mqPassword: env('CLEARING_PASSWORD', ''),
  mqTimeoutMs: Number(env('CLEARING_TIMEOUT_MS', '8000')),
  mqPollMs: Number(env('CLEARING_IN_POLL_MS', '250')),
  dropHost: env('DROP_HOST', 'localhost'),
  dropPort: Number(env('DROP_PORT', '2222')),
  dropUser: env('DROP_USER', 'remit'),
  dropPassword: env('DROP_PASSWORD', ''),
};

const OUT_QUEUE = 'CLEARING.OUT';
const IN_QUEUE = 'CLEARING.IN';
const KYC_NS = 'urn:example:remit:kyc';
const SOAP_NS = 'http://schemas.xmlsoap.org/soap/envelope/';
const PACS008_NS = 'urn:example:remit:clearing:pacs008:v1';
const PACS002_NS = 'urn:example:remit:clearing:pacs002:v1';
const SETTLEMENT_DIR = 'outbound';
const RECON_DIR = 'inbound';

const db = new pg.Pool({
  connectionString: env('REMIT_DB_URL', 'postgres://remit:remit@localhost:55434/remit'),
  max: 8,
});

type TransferStatus = 'SENT' | 'SETTLED' | 'REJECTED' | 'REVERSED' | 'REVERSAL_PENDING';

interface TransferInput {
  fromAccount: string;
  toAccount: string;
  beneficiaryName: string;
  customerId: string;
  fullName: string;
  /** Minor units (sen), a BigInt: no amount or total of this service ever goes through a float. */
  amountMinor: bigint;
  valueDate: string;
}

interface TransferRow {
  id: string;
  from_account: string;
  to_account: string;
  beneficiary_name: string;
  customer_id: string;
  amount_minor: string;
  currency: 'IDR';
  value_date: string;
  status: TransferStatus;
  reject_reason: string | null;
  created_at: Date;
}

class Reject extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/**
 * The service's log contract (service.yaml `logs:`): one JSON object per line on stdout with `timestamp`, `level` and
 * `message`, plus `traceId` (from the request's W3C `traceparent`) while a request is being served, and an `event` for
 * an audit record. Nothing here may carry a card number, a credential or an account number.
 */
type Level = 'debug' | 'info' | 'warn' | 'error';
const traces = new AsyncLocalStorage<string | undefined>();
const log = (message: string, fields: Record<string, unknown> = {}, level: Level = 'info'): void => {
  const traceId = traces.getStore();
  const line = { timestamp: new Date().toISOString(), level, message, ...(traceId ? { traceId } : {}), ...fields };
  process.stdout.write(`${JSON.stringify(line)}\n`);
};
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const traceIdOf = (req: IncomingMessage): string | undefined =>
  /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(String(req.headers.traceparent ?? ''))?.[1];

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  res.setHeader('X-Request-Id', randomUUID());
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? ''))
    throw new Reject(400, 'invalid_request', 'the body must be application/json');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new Reject(400, 'invalid_request', 'the body is not valid JSON');
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Amounts and dates: amounts travel as strings with exactly two decimals, and are stored in sen.
// ---------------------------------------------------------------------------------------------------------------

const AMOUNT = /^(0|[1-9][0-9]{0,9})\.([0-9]{2})$/;

/** An amount with exactly two decimals in sen, zero allowed (a fee may be nothing); undefined when it is not one. */
function minorOf(amount: string): bigint | undefined {
  const match = AMOUNT.exec(amount);
  return match ? BigInt(match[1]) * 100n + BigInt(match[2]) : undefined;
}

/** A positive amount in sen: what a transfer or a settled row may carry. */
function toMinor(amount: string): bigint | undefined {
  const minor = minorOf(amount);
  return minor !== undefined && minor >= 1n ? minor : undefined;
}

const fromMinor = (minor: bigint | string): string => {
  const value = BigInt(minor);
  return `${value / 100n}.${String(value % 100n).padStart(2, '0')}`;
};

function realDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toISOString().slice(0, 10) === value;
}

const CONTROL = /\p{Cc}/u;

function transferInput(raw: unknown): TransferInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Reject(400, 'invalid_request', 'the body must be an object');
  const input = raw as Record<string, unknown>;
  const allowed = ['fromAccount', 'toAccount', 'beneficiaryName', 'customerId', 'fullName', 'amount', 'valueDate'];
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new Reject(400, 'invalid_request', `unknown field ${unknown[0]}`);
  const text = (name: string, check: (value: string) => boolean, rule: string): string => {
    const value = input[name];
    if (typeof value !== 'string' || !check(value)) throw new Reject(400, 'invalid_request', `${name} must be ${rule}`);
    return value;
  };
  const fromAccount = text('fromAccount', (v) => /^[0-9]{16}$/.test(v), '16 digits');
  const toAccount = text('toAccount', (v) => /^[0-9]{16}$/.test(v), '16 digits');
  // 35 characters is what the clearing house's own message allows a name; a longer one is refused, never cut.
  const beneficiaryName = text(
    'beneficiaryName',
    (v) => v.trim() === v && v.length >= 1 && v.length <= 35 && !CONTROL.test(v),
    'a name of 1 to 35 characters without surrounding blanks',
  );
  const customerId = text('customerId', (v) => /^[A-Za-z0-9._-]{3,64}$/.test(v), '3 to 64 letters, digits, . _ -');
  const fullName = text(
    'fullName',
    (v) => v.trim() === v && v.length >= 1 && v.length <= 140 && !CONTROL.test(v),
    'a name of 1 to 140 characters without surrounding blanks',
  );
  const amount = text('amount', (v) => toMinor(v) !== undefined, 'a positive amount with exactly two decimals');
  const valueDate = text('valueDate', realDate, 'a date as YYYY-MM-DD');
  return { fromAccount, toAccount, beneficiaryName, customerId, fullName, amountMinor: toMinor(amount)!, valueDate };
}

// ---------------------------------------------------------------------------------------------------------------
// XML by hand: the messages here are small and fixed, so the app needs no XML library.
// ---------------------------------------------------------------------------------------------------------------

const escapeXml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const unescapeXml = (value: string) =>
  value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

/** The inner XML of the first element with this local name that is declared in `namespace`, or undefined. */
function findElement(xml: string, namespace: string, local: string): string | undefined {
  const open = new RegExp(`<(?:([A-Za-z_][\\w.-]*):)?${local}(?:\\s[^>]*)?>`, 'g');
  for (let match = open.exec(xml); match; match = open.exec(xml)) {
    const prefix = match[1];
    const declared = prefix ? `xmlns:${prefix}="${namespace}"` : `xmlns="${namespace}"`;
    if (!xml.includes(declared)) continue;
    const close = new RegExp(`</${prefix ? `${prefix}:` : ''}${local}>`).exec(xml.slice(open.lastIndex));
    if (!close) return undefined;
    return xml.slice(open.lastIndex, open.lastIndex + close.index);
  }
  return undefined;
}

/** The inner XML of an element below one findElement already placed in its namespace (any prefix). */
function childElement(inner: string, local: string): string | undefined {
  const match = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${local}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z_][\\w.-]*:)?${local}>`,
  ).exec(inner);
  return match ? match[1] : undefined;
}

/** The text of a leaf child element (any prefix, declared in `namespace` somewhere above). */
function childText(inner: string, local: string): string | undefined {
  const match = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${local}(?:\\s[^>]*)?>([^<]*)</(?:[A-Za-z_][\\w.-]*:)?${local}>`,
  ).exec(inner);
  return match ? unescapeXml(match[1]) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// KYC screening: SOAP 1.1 over HTTP.
// ---------------------------------------------------------------------------------------------------------------

function screeningRequest(input: TransferInput): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soapenv:Envelope xmlns:soapenv="${SOAP_NS}"><soapenv:Body>` +
    `<ScreenCustomerRequest xmlns="${KYC_NS}">` +
    `<customerId>${escapeXml(input.customerId)}</customerId>` +
    `<fullName>${escapeXml(input.fullName)}</fullName>` +
    `</ScreenCustomerRequest></soapenv:Body></soapenv:Envelope>`
  );
}

/** Returns when the customer is clear to send money; throws a Reject otherwise. Anything unclear is a refusal. */
async function screen(input: TransferInput): Promise<void> {
  const unavailable = (why: string) => new Reject(503, 'unavailable', `customer screening is unavailable: ${why}`);
  let status: number;
  let text: string;
  try {
    const response = await fetch(config.kycUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"urn:example:remit:kyc/ScreenCustomer"' },
      body: screeningRequest(input),
      signal: AbortSignal.timeout(config.kycTimeoutMs),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    throw unavailable(
      error instanceof Error && error.name === 'TimeoutError' ? 'it did not answer in time' : 'it cannot be reached',
    );
  }

  if (findElement(text, SOAP_NS, 'Fault') !== undefined) {
    if (findElement(text, KYC_NS, 'UnknownCustomerFault') !== undefined)
      throw new Reject(422, 'unknown_customer', 'the customer is not known to the screening service');
    if (findElement(text, KYC_NS, 'ServiceUnavailableFault') !== undefined) throw unavailable('it reported a fault');
    throw unavailable('it answered with a fault this service does not know');
  }
  if (status !== 200) throw unavailable(`it answered HTTP ${status}`);
  const answer = findElement(text, KYC_NS, 'ScreenCustomerResponse');
  const result = answer === undefined ? undefined : childText(answer, 'result');
  if (result === 'CLEAR') return;
  if (result === 'REVIEW') throw new Reject(422, 'screening_review', 'the customer needs a manual screening review');
  if (result === 'BLOCKED') throw new Reject(422, 'screening_blocked', 'the customer is blocked');
  throw unavailable('its answer was not understood');
}

// ---------------------------------------------------------------------------------------------------------------
// Core banking host: ISO 8583 over TCP, a 2-byte big-endian length before every message, ASCII fields.
// Fields (deps/corebank.iso8583.yaml): 2 account (LL), 3 processing code, 4 amount, 7 date and time, 11 STAN,
// 37 RRN, 39 response code, 41 terminal id.
// ---------------------------------------------------------------------------------------------------------------

type IsoFields = Record<number, string>;
interface IsoMessage {
  mti: string;
  fields: IsoFields;
}

/** Field number -> fixed length, or 'LL' for a two-digit length prefix. */
const ISO_LAYOUT: Record<number, number | 'LL'> = { 2: 'LL', 3: 6, 4: 12, 7: 10, 11: 6, 37: 12, 39: 2, 41: 8 };

function encodeIso(message: IsoMessage): Buffer {
  const bitmap = Buffer.alloc(8);
  const parts: Buffer[] = [Buffer.from(message.mti, 'ascii'), bitmap];
  for (const number of Object.keys(message.fields)
    .map(Number)
    .sort((a, b) => a - b)) {
    const layout = ISO_LAYOUT[number];
    const value = message.fields[number];
    if (layout === undefined) throw new Error(`field ${number} is not in the host's specification`);
    if (layout === 'LL') {
      if (value.length < 1 || value.length > 19) throw new Error(`field ${number} does not fit its length`);
      parts.push(Buffer.from(String(value.length).padStart(2, '0') + value, 'ascii'));
    } else {
      // Never padded or cut here: the caller builds a value of exactly the field's length.
      if (value.length !== layout) throw new Error(`field ${number} must be ${layout} characters`);
      parts.push(Buffer.from(value, 'ascii'));
    }
    bitmap[Math.floor((number - 1) / 8)] |= 0x80 >>> ((number - 1) % 8);
  }
  const body = Buffer.concat(parts);
  const frame = Buffer.alloc(2 + body.length);
  frame.writeUInt16BE(body.length, 0);
  body.copy(frame, 2);
  return frame;
}

/** The message of a frame body, or undefined when it is not a message this service understands. */
function decodeIso(body: Buffer): IsoMessage | undefined {
  if (body.length < 12) return undefined;
  const mti = body.subarray(0, 4).toString('latin1');
  const bitmap = body.subarray(4, 12);
  if ((bitmap[0] & 0x80) !== 0) return undefined; // a secondary bitmap: not in this host's profile
  const fields: IsoFields = {};
  let offset = 12;
  for (let number = 2; number <= 64; number++) {
    if ((bitmap[Math.floor((number - 1) / 8)] & (0x80 >>> ((number - 1) % 8))) === 0) continue;
    const layout = ISO_LAYOUT[number];
    if (layout === undefined) return undefined;
    let length: number;
    if (layout === 'LL') {
      const prefix = body.subarray(offset, offset + 2).toString('latin1');
      if (!/^\d\d$/.test(prefix)) return undefined;
      length = Number(prefix);
      offset += 2;
    } else length = layout;
    if (offset + length > body.length) return undefined;
    fields[number] = body.subarray(offset, offset + length).toString('latin1');
    offset += length;
  }
  return offset === body.length ? { mti, fields } : undefined;
}

type Exchange = { kind: 'answer'; message: IsoMessage } | { kind: 'no-answer' } | { kind: 'unreachable' };

/**
 * Sends one request and waits for the answer to THAT request (same STAN and RRN, the documented answer MTI).
 * "unreachable": nothing was sent. "no-answer": the request may have reached the host, but no valid answer came back
 * in time (a silent host, a closed connection, answers to other requests): the outcome is unknown.
 */
function exchange(request: IsoMessage, answerMti: string, timeoutMs: number): Promise<Exchange> {
  return new Promise((resolve) => {
    let connected = false;
    let settled = false;
    let pending = Buffer.alloc(0);
    const socket = createConnection({ host: config.corebankHost, port: config.corebankPort });
    const finish = (outcome: Exchange) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ kind: 'no-answer' }), timeoutMs);
    socket.on('connect', () => {
      connected = true;
      socket.write(encodeIso(request));
    });
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2 && pending.length >= 2 + pending.readUInt16BE(0)) {
        const length = pending.readUInt16BE(0);
        const message = decodeIso(pending.subarray(2, 2 + length));
        pending = pending.subarray(2 + length);
        if (
          message &&
          message.mti === answerMti &&
          message.fields[11] === request.fields[11] &&
          message.fields[37] === request.fields[37]
        )
          return finish({ kind: 'answer', message });
        log(`corebank: ignored a message that does not answer STAN ${request.fields[11]}`, {}, 'warn');
      }
    });
    socket.on('error', () => finish(connected ? { kind: 'no-answer' } : { kind: 'unreachable' }));
    socket.on('close', () => finish(connected ? { kind: 'no-answer' } : { kind: 'unreachable' }));
  });
}

const isoDateTime = (now: Date) =>
  `${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}` +
  `${String(now.getUTCHours()).padStart(2, '0')}${String(now.getUTCMinutes()).padStart(2, '0')}${String(now.getUTCSeconds()).padStart(2, '0')}`;

/** Field 4: the amount in sen, zero-padded to 12 digits. */
const amountField = (minor: bigint) => String(minor).padStart(12, '0');

interface Debit {
  fields: IsoFields;
}

async function newDebit(input: TransferInput): Promise<Debit> {
  const { rows } = await db.query<{ stan: string }>("SELECT nextval('stan_seq')::text AS stan");
  const stan = rows[0].stan.padStart(6, '0');
  const now = new Date();
  // The RRN is the date and the STAN: 12 characters, one per request of the day.
  const rrn = `${String(now.getUTCFullYear() % 100).padStart(2, '0')}${isoDateTime(now).slice(0, 4)}${stan}`;
  return {
    fields: {
      2: input.fromAccount,
      3: '400000',
      4: amountField(input.amountMinor),
      7: isoDateTime(now),
      11: stan,
      37: rrn,
      41: config.terminalId,
    },
  };
}

/** The debit's outcome: resolves when the host debited, throws a Reject for every other answer. */
type DebitOutcome = 'debited' | 'unknown';

async function debit(debitRequest: Debit): Promise<DebitOutcome> {
  const outcome = await exchange({ mti: '0200', fields: debitRequest.fields }, '0210', config.corebankTimeoutMs);
  if (outcome.kind === 'unreachable') throw new Reject(503, 'unavailable', 'the core banking host cannot be reached');
  if (outcome.kind === 'no-answer') return 'unknown';
  switch (outcome.message.fields[39]) {
    case '00':
      return 'debited';
    case '51':
      throw new Reject(402, 'insufficient_funds', 'the account has insufficient funds');
    case '05':
      throw new Reject(403, 'declined', 'the core banking host declined the debit');
    case '91':
    case '96':
      throw new Reject(503, 'unavailable', 'the core banking host could not process the debit');
    default:
      // A code the host's specification does not list: whether the account was debited is unknown.
      return 'unknown';
  }
}

/** Reverses the debit (same account, processing code, amount, STAN, RRN and terminal; a new time). */
async function reverse(debitRequest: Debit): Promise<'REVERSED' | 'REVERSAL_PENDING'> {
  const fields: IsoFields = { ...debitRequest.fields, 7: isoDateTime(new Date()) };
  const outcome = await exchange({ mti: '0420', fields }, '0430', config.corebankTimeoutMs);
  return outcome.kind === 'answer' && outcome.message.fields[39] === '00' ? 'REVERSED' : 'REVERSAL_PENDING';
}

// ---------------------------------------------------------------------------------------------------------------
// Clearing house: IBM MQ through the messaging REST API.
// ---------------------------------------------------------------------------------------------------------------

function mqUrl(queue: string): string {
  return `${config.mqRestUrl}/ibmmq/rest/v3/messaging/qmgr/${encodeURIComponent(config.mqQueueManager)}/queue/${encodeURIComponent(queue)}/message`;
}

const mqHeaders = (): Record<string, string> => ({
  Authorization: `Basic ${Buffer.from(`${config.mqUser}:${config.mqPassword}`).toString('base64')}`,
  'ibm-mq-rest-csrf-token': 'remit',
});

async function mqPut(queue: string, body: string): Promise<void> {
  const response = await fetch(mqUrl(queue), {
    method: 'POST',
    headers: { ...mqHeaders(), 'Content-Type': 'text/plain;charset=utf-8' },
    body,
    signal: AbortSignal.timeout(config.mqTimeoutMs),
  });
  if (!response.ok) throw new Error(`MQ put to ${queue} answered HTTP ${response.status}`);
}

/** A destructive get: the next message, or undefined when the queue is empty. */
async function mqGet(queue: string): Promise<string | undefined> {
  const response = await fetch(mqUrl(queue), {
    method: 'DELETE',
    headers: mqHeaders(),
    signal: AbortSignal.timeout(config.mqTimeoutMs),
  });
  if (response.status === 204) return undefined;
  if (!response.ok) throw new Error(`MQ get from ${queue} answered HTTP ${response.status}`);
  return response.text();
}

function creditTransfer(id: string, input: TransferInput, createdAt: Date): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Document xmlns="${PACS008_NS}"><FIToFICstmrCdtTrf>` +
    `<GrpHdr><MsgId>M${id}</MsgId><CreDtTm>${createdAt.toISOString()}</CreDtTm><NbOfTxs>1</NbOfTxs></GrpHdr>` +
    `<CdtTrfTxInf>` +
    `<PmtId><EndToEndId>${id}</EndToEndId></PmtId>` +
    `<IntrBkSttlmAmt Ccy="IDR">${fromMinor(input.amountMinor)}</IntrBkSttlmAmt>` +
    `<IntrBkSttlmDt>${input.valueDate}</IntrBkSttlmDt>` +
    `<Dbtr><Nm>${escapeXml(input.fullName)}</Nm></Dbtr>` +
    `<DbtrAcct><Id><Othr><Id>${input.fromAccount}</Id></Othr></Id></DbtrAcct>` +
    `<Cdtr><Nm>${escapeXml(input.beneficiaryName)}</Nm></Cdtr>` +
    `<CdtrAcct><Id><Othr><Id>${input.toAccount}</Id></Othr></Id></CdtrAcct>` +
    `</CdtTrfTxInf></FIToFICstmrCdtTrf></Document>`
  );
}

/** What a status report says, or undefined when the message is not a status report this service understands. */
function statusReport(xml: string): { id: string; status: 'ACSC' | 'RJCT'; reason?: string } | undefined {
  const report = findElement(xml, PACS002_NS, 'FIToFIPmtStsRpt');
  if (report === undefined) return undefined;
  const id = childText(report, 'OrgnlEndToEndId');
  const status = childText(report, 'TxSts');
  if (!id || (status !== 'ACSC' && status !== 'RJCT')) return undefined;
  const reasonInfo = childElement(report, 'StsRsnInf');
  const reason = reasonInfo === undefined ? undefined : childText(reasonInfo, 'Cd');
  return { id, status, reason };
}

/** Applies one status report to its transfer; a report that is unknown, malformed or out of order changes nothing. */
async function applyStatusReport(message: string): Promise<void> {
  const report = statusReport(message);
  if (!report) return log('clearing: dropped a message that is not a status report', {}, 'warn');
  const status = report.status === 'ACSC' ? 'SETTLED' : 'REJECTED';
  const reason = report.status === 'RJCT' ? (report.reason ?? 'NARR') : null;
  const { rowCount } = await db.query(
    `UPDATE transfers SET status = $2, reject_reason = $3, updated_at = now() WHERE id = $1 AND status = 'SENT'`,
    [report.id, status, reason],
  );
  if (rowCount === 0)
    log(`clearing: dropped a status report for ${report.id}: no such transfer waiting for one`, {}, 'warn');
  else log(`clearing: ${report.id} is ${status}`);
}

async function consumeStatusReports(): Promise<never> {
  for (;;) {
    try {
      const message = await mqGet(IN_QUEUE);
      if (message === undefined) {
        await new Promise((resolve) => setTimeout(resolve, config.mqPollMs));
        continue;
      }
      try {
        await applyStatusReport(message);
      } catch (error) {
        // A message that cannot be applied is dropped, never retried forever: it must not stop the consumer.
        log(`clearing: dropped a status report that failed: ${errorText(error)}`, {}, 'warn');
      }
    } catch (error) {
      log(`clearing: cannot read ${IN_QUEUE}: ${errorText(error)}`, {}, 'error');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Transfers.
// ---------------------------------------------------------------------------------------------------------------

const toTransfer = (row: TransferRow) => ({
  id: row.id,
  status: row.status,
  amount: fromMinor(row.amount_minor),
  currency: row.currency,
  valueDate: row.value_date,
  toAccount: row.to_account,
  beneficiaryName: row.beneficiary_name,
  customerId: row.customer_id,
  ...(row.reject_reason ? { rejectReason: row.reject_reason } : {}),
  createdAt: row.created_at.toISOString(),
});

async function storeTransfer(id: string, input: TransferInput, status: TransferStatus): Promise<void> {
  await db.query(
    `INSERT INTO transfers (id, from_account, to_account, beneficiary_name, customer_id, full_name, amount_minor, currency, value_date, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'IDR', $8, $9)`,
    [
      id,
      input.fromAccount,
      input.toAccount,
      input.beneficiaryName,
      input.customerId,
      input.fullName,
      input.amountMinor.toString(),
      input.valueDate,
      status,
    ],
  );
}

async function createTransfer(req: IncomingMessage) {
  const input = transferInput(await readJson(req));
  const id = `TRF-${randomBytes(8).toString('hex').toUpperCase()}`;

  await screen(input);

  const request = await newDebit(input);
  const outcome = await debit(request);
  if (outcome === 'unknown') {
    // The debit may have happened: reverse it, and say so. Nothing is claimed that the host did not confirm.
    const status = await reverse(request);
    await storeTransfer(id, input, status);
    throw new Reject(504, 'host_timeout', 'the core banking host did not answer the debit; the debit was reversed', {
      transferId: id,
    });
  }

  await storeTransfer(id, input, 'SENT');
  try {
    await mqPut(OUT_QUEUE, creditTransfer(id, input, new Date()));
  } catch (error) {
    log(`clearing: could not put ${id} on ${OUT_QUEUE}: ${errorText(error)}`, {}, 'error');
    const status = await reverse(request);
    await db.query('UPDATE transfers SET status = $2, updated_at = now() WHERE id = $1', [id, status]);
    throw new Reject(503, 'unavailable', 'the clearing house queue is unavailable; the debit was reversed', {
      transferId: id,
    });
  }
  // The audit record of a completed transfer: who, which transfer, how much. No account number, no name.
  log('transfer completed', {
    event: 'transfer.completed',
    actor: 'api-key',
    transferId: id,
    amount: fromMinor(input.amountMinor),
    currency: 'IDR',
  });
  return {
    id,
    status: 'SENT' as const,
    amount: fromMinor(input.amountMinor),
    currency: 'IDR' as const,
    valueDate: input.valueDate,
  };
}

async function getTransfer(id: string) {
  if (!/^TRF-[0-9A-F]{16}$/.test(id)) throw new Reject(404, 'not_found', 'no transfer with that id');
  const { rows } = await db.query<TransferRow>(
    'SELECT *, value_date::text AS value_date FROM transfers WHERE id = $1',
    [id],
  );
  if (rows.length === 0) throw new Reject(404, 'not_found', `no transfer ${id}`);
  return toTransfer(rows[0]);
}

// ---------------------------------------------------------------------------------------------------------------
// SFTP drop: the settlement file out, the reconciliation file in.
// ---------------------------------------------------------------------------------------------------------------

type Sftp = import('ssh2').SFTPWrapper;

/** The host key of the first connection; a different key later is refused (trust on first use). */
let trustedHostKey: string | undefined;

function withSftp<T>(run: (sftp: Sftp) => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const client = new ssh2.Client();
    let done = false;
    const end = (error: Error | undefined, value?: T) => {
      if (done) return;
      done = true;
      client.end();
      if (error) reject(error);
      else resolve(value as T);
    };
    client.on('error', (error: Error) => end(error));
    client.on('ready', () => {
      client.sftp((error, sftp) => {
        if (error) return end(error);
        run(sftp).then(
          (value) => end(undefined, value),
          (failure: unknown) => end(failure instanceof Error ? failure : new Error(String(failure))),
        );
      });
    });
    client.connect({
      host: config.dropHost,
      port: config.dropPort,
      username: config.dropUser,
      password: config.dropPassword,
      readyTimeout: 10_000,
      hostVerifier: (key: Buffer) => {
        const seen = createHash('sha256').update(key).digest('base64');
        trustedHostKey ??= seen;
        return trustedHostKey === seen;
      },
    });
  });
}

const call = <T>(run: (done: (error: Error | null | undefined, value?: T) => void) => void): Promise<T> =>
  new Promise<T>((resolve, reject) => run((error, value) => (error ? reject(error) : resolve(value as T))));

interface SettlementRow {
  id: string;
  amount_minor: string;
  to_account: string;
}

const compactDate = (value: string) => value.replace(/-/g, '');

/** A fixed-width settlement file: header, one detail line per settled transfer, a trailer with count and total. */
async function writeSettlement(valueDate: string): Promise<{ file: string; count: number; total: string }> {
  const connection = await db.connect();
  let details: SettlementRow[];
  let count: number;
  let total: string;
  try {
    // One snapshot for the lines and the trailer, so a status report arriving meanwhile cannot make them disagree.
    await connection.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    details = (
      await connection.query<SettlementRow>(
        `SELECT id, amount_minor::text, to_account FROM transfers
         WHERE value_date = $1 AND status = 'SETTLED' ORDER BY created_at, id`,
        [valueDate],
      )
    ).rows;
    const trailer = (
      await connection.query<{ count: string; total: string }>(
        `SELECT count(*) FILTER (WHERE status = 'SETTLED')::text AS count,
                coalesce(sum(amount_minor) FILTER (WHERE status = 'SETTLED'), 0)::text AS total
         FROM transfers WHERE value_date = $1`,
        [valueDate],
      )
    ).rows[0];
    count = Number(trailer.count);
    total = fromMinor(trailer.total);
    await connection.query('COMMIT');
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }

  const date = compactDate(valueDate);
  const lines = [
    `H${date}`,
    ...details.map(
      (row) =>
        `D${row.id.padEnd(20)}${date}${fromMinor(row.amount_minor).replace('.', '').padStart(15, '0')}IDR${row.to_account.padEnd(16)}`,
    ),
    `T${String(count).padStart(8, '0')}${total.replace('.', '').padStart(18, '0')}`,
  ];
  const content = Buffer.from(lines.map((line) => `${line}\r\n`).join(''), 'ascii');
  const file = `SETTLE_${date}.txt`;

  await withSftp(async (sftp) => {
    // Written under a hidden temporary name and renamed, so a reader never sees half a file.
    const temporary = `${SETTLEMENT_DIR}/.${file}.${randomUUID()}.part`;
    await call((done) => sftp.writeFile(temporary, content, { mode: 0o644 }, (error) => done(error)));
    try {
      // An earlier run for the same value date is replaced in one step (OpenSSH's posix-rename).
      await call((done) => sftp.ext_openssh_rename(temporary, `${SETTLEMENT_DIR}/${file}`, (error) => done(error)));
    } catch (error) {
      await call((done) => sftp.unlink(temporary, (e) => done(e))).catch(() => undefined);
      throw error;
    }
  });
  return { file, count, total };
}

/** The rows of a CSV text (RFC 4180 quoting, comma-separated). Throws on a quote that never closes. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        value += '"';
        i++;
      } else if (char === '"') quoted = false;
      else value += char;
    } else if (char === '"' && value === '') quoted = true;
    else if (char === ',') {
      row.push(value);
      value = '';
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(value);
      rows.push(row);
      row = [];
      value = '';
    } else value += char;
  }
  if (quoted) throw new Error('a quoted value never ends');
  if (value !== '' || row.length > 0) {
    row.push(value);
    rows.push(row);
  }
  return rows;
}

const RECON_HEADER = ['transfer_id', 'value_date', 'amount', 'fee', 'status'];

async function reconcile(
  file: string,
): Promise<{ matched: number; mismatches: Array<{ transferId: string; reason: string }> }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(file))
    throw new Reject(400, 'invalid_request', 'file must be a plain file name');
  let content: Buffer;
  try {
    content = await withSftp((sftp) => call<Buffer>((done) => sftp.readFile(`${RECON_DIR}/${file}`, done)));
  } catch (error) {
    if ((error as { code?: number }).code === 2) throw new Reject(404, 'not_found', `no reconciliation file ${file}`);
    throw new Reject(503, 'unavailable', 'the drop folder is unavailable');
  }

  let rows: string[][];
  try {
    rows = parseCsv(content.toString('utf8'));
  } catch (error) {
    throw new Reject(422, 'invalid_file', `${file}: ${(error as Error).message}`);
  }
  if (rows.length === 0 || rows[0].join(',') !== RECON_HEADER.join(','))
    throw new Reject(422, 'invalid_file', `${file}: the header must be ${RECON_HEADER.join(',')}`);

  const entries: Array<{ transferId: string; amountMinor: bigint; status: string }> = [];
  for (const [index, row] of rows.slice(1).entries()) {
    const [transferId, valueDate, amount, fee, status] = row;
    const amountMinor = toMinor(amount ?? '');
    if (
      row.length !== RECON_HEADER.length ||
      !/^TRF-[0-9A-F]{16}$/.test(transferId) ||
      !realDate(valueDate) ||
      // A settled or rejected row always carries the transfer's amount, which is never nothing; the fee may be.
      amountMinor === undefined ||
      minorOf(fee ?? '') === undefined ||
      (status !== 'SETTLED' && status !== 'REJECTED')
    )
      throw new Reject(422, 'invalid_file', `${file}: row ${index + 2} is not a valid reconciliation row`);
    entries.push({ transferId, amountMinor, status });
  }

  const mismatches: Array<{ transferId: string; reason: string }> = [];
  const seen = new Set<string>();
  let matched = 0;
  for (const entry of entries) {
    const reason = await mismatchOf(entry, seen);
    seen.add(entry.transferId);
    if (reason) mismatches.push({ transferId: entry.transferId, reason });
    else matched++;
  }
  return { matched, mismatches };
}

async function mismatchOf(
  entry: { transferId: string; amountMinor: bigint; status: string },
  seen: Set<string>,
): Promise<string | undefined> {
  if (seen.has(entry.transferId)) return 'duplicate_row';
  const { rows } = await db.query<TransferRow>('SELECT * FROM transfers WHERE id = $1', [entry.transferId]);
  if (rows.length === 0) return 'unknown_transfer';
  if (BigInt(rows[0].amount_minor) !== entry.amountMinor) return 'amount_mismatch';
  if (rows[0].status !== entry.status) return 'status_mismatch';
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP.
// ---------------------------------------------------------------------------------------------------------------

async function settlementJob(req: IncomingMessage) {
  const raw = await readJson(req);
  const body =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  if (
    !body ||
    Object.keys(body).some((key) => key !== 'valueDate') ||
    typeof body.valueDate !== 'string' ||
    !realDate(body.valueDate)
  )
    throw new Reject(400, 'invalid_request', 'the body must be { valueDate: YYYY-MM-DD }');
  try {
    return await writeSettlement(body.valueDate);
  } catch (error) {
    if (error instanceof Reject) throw error;
    log(`settlement: ${errorText(error)}`, {}, 'error');
    throw new Reject(503, 'unavailable', 'the settlement file could not be written');
  }
}

async function reconcileJob(req: IncomingMessage) {
  const raw = await readJson(req);
  const body =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  if (!body || Object.keys(body).some((key) => key !== 'file') || typeof body.file !== 'string')
    throw new Reject(400, 'invalid_request', 'the body must be { file: <name of a file in the inbound folder> }');
  return reconcile(body.file);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const method = req.method ?? 'GET';
  if (url.pathname === '/health') {
    if (method !== 'GET') return send(res, 405, undefined, { Allow: 'GET' });
    await db.query('SELECT 1');
    return send(res, 200, { status: 'UP' });
  }
  const item = /^\/transfers\/([^/]+)$/.exec(url.pathname);
  const allowed =
    url.pathname === '/transfers' || url.pathname === '/jobs/settlement' || url.pathname === '/jobs/reconcile'
      ? ['POST']
      : item
        ? ['GET']
        : undefined;
  if (!allowed) throw new Reject(404, 'not_found', `no resource ${url.pathname}`);
  if (!allowed.includes(method)) return send(res, 405, undefined, { Allow: allowed.join(', ') });

  if (req.headers['x-api-key'] !== config.apiKey)
    throw new Reject(401, 'unauthorized', 'a valid X-Api-Key is required');

  if (url.pathname === '/transfers') return send(res, 201, await createTransfer(req));
  if (url.pathname === '/jobs/settlement') return send(res, 200, await settlementJob(req));
  if (url.pathname === '/jobs/reconcile') return send(res, 200, await reconcileJob(req));
  let id: string;
  try {
    id = decodeURIComponent(item![1]);
  } catch {
    throw new Reject(404, 'not_found', 'no transfer with that id');
  }
  return send(res, 200, await getTransfer(id));
}

async function main(): Promise<void> {
  await db.query(`CREATE SEQUENCE IF NOT EXISTS stan_seq MINVALUE 1 MAXVALUE 999999 CYCLE`);
  await db.query(`CREATE TABLE IF NOT EXISTS transfers (
    id text PRIMARY KEY,
    from_account text NOT NULL,
    to_account text NOT NULL,
    beneficiary_name text NOT NULL,
    customer_id text NOT NULL,
    full_name text NOT NULL,
    amount_minor bigint NOT NULL,
    currency text NOT NULL,
    value_date date NOT NULL,
    status text NOT NULL,
    reject_reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  createServer((req, res) =>
    traces.run(traceIdOf(req), () => {
      res.on('finish', () =>
        log('request', { method: req.method, path: (req.url ?? '').split('?')[0], status: res.statusCode }),
      );
      handle(req, res).catch((error: unknown) => {
        if (error instanceof Reject) {
          const headers: Record<string, string> = error.status === 401 ? { 'WWW-Authenticate': 'ApiKey' } : {};
          send(res, error.status, { code: error.code, message: error.message, ...error.extra }, headers);
        } else {
          log('unhandled error', { error: errorText(error) }, 'error');
          send(res, 500, { code: 'internal_error', message: String(error) });
        }
      });
    }),
  ).listen(config.port, () => log(`example-remit listening on :${config.port}`));
  void consumeStatusReports();
}

main().catch((error: unknown) => {
  log('example-remit failed to start', { error: errorText(error) }, 'error');
  process.exit(1);
});
